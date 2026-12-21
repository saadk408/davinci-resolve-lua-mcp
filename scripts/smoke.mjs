#!/usr/bin/env node
// smoke.mjs: the end-to-end smoke test. It spawns the BUILT server
// (server/index.js) over stdio exactly as Claude Desktop does, connects with the MCP client and
// drives the tools against the live bridge running inside DaVinci Resolve. It creates and deletes a
// timeline named bridge-smoke, puts a generator or a root-bin clip on it, adds and deletes markers
// on it and renders it into a temp directory. The render changes the project's render TargetDir and
// CustomName (the API has no getter to restore them), so --project must name the open scratch
// project. Nothing else is touched; SaveProject is never called. One line per check, then
// `SMOKE_RESULT: PASS|FAIL`; exit 0 only when nothing failed. Plain Node 20 ESM; the only
// dependency is @modelcontextprotocol/client (a devDependency).
//
//   node scripts/smoke.mjs --project <name>   run every check (the name must equal the open project)
//   node scripts/smoke.mjs --stop             ask the bridge loop to exit (stop_bridge) and quit
//   --no-render      skip the render measurement
//   --timeout <s>    seconds each run_lua waits for the bridge (default 30)
//
// The request-slot lock (<state_dir>/lock) is taken per request, so this script and the installed
// extension can share the bridge; `lock_held` means another server kept the slot busy for longer
// than the wait (a long chunk elsewhere): retry, or stop that server.
// RLB_* variables in the environment are forwarded to the spawned server (the stdio transport does
// not inherit the environment on its own); RLB_LOG_LEVEL defaults to debug here and the server's
// stderr goes to .out/smoke-server.log.
import { execFileSync } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);

function opt(name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
}

const projectArg = opt('--project', '') || undefined; // an empty SMOKE_PROJECT counts as absent
const stopOnly = args.includes('--stop');
const noRender = args.includes('--no-render');
const toolTimeoutS = Number(opt('--timeout', '30'));
// Purpose-built tools wait the server's default (RLB_DEFAULT_TIMEOUT_S, 30 s); run_lua waits --timeout.
const serverDefaultS = Number(process.env.RLB_DEFAULT_TIMEOUT_S ?? '30') || 30;
const defaultWaitS = Math.max(toolTimeoutS, serverDefaultS);

const TOOL_NAMES = [
  'resolve_status', 'run_lua', 'get_project_info', 'list_projects', 'list_timelines',
  'list_media_pool_clips', 'get_timeline_items', 'add_marker', 'delete_markers',
  'set_current_timeline', 'open_project', 'render_current_timeline', 'get_render_status',
  'stop_bridge', 'scripting_api_docs', 'backup_project', 'duplicate_timeline', 'create_timeline',
  'get_timeline_settings', 'undo_hint', 'capture_frame', 'create_bin', 'import_media', 'append_clips',
  'delete_timeline_items', 'trim_timeline_item', 'set_clip_properties',
  'set_clip_color', 'set_clips_enabled', 'add_markers_batch', 'find_clip', 'set_timeline_format',
  'import_timeline_file', 'add_overlay', 'set_cinematic_crop',
  'list_luts', 'apply_lut', 'apply_cdl', 'apply_look', 'copy_grade', 'manage_grade_versions', 'reset_grades',
  'add_title', 'add_logo', 'add_lower_third', 'add_intro_outro', 'apply_fusion_template', 'add_end_card',
  'make_vertical_variant',
];
const SMOKE_TIMELINE = 'bridge-smoke';
const WATCHDOG_MS = 10 * 60 * 1000;
const RENDER_DEADLINE_MS = 120_000;

function die(message) {
  console.error(`smoke: ${message}`);
  process.exit(2);
}

if (!Number.isInteger(toolTimeoutS) || toolTimeoutS < 1 || toolTimeoutS > 300) die('--timeout must be an integer 1..300');

/** A minimal, clip-free, marker-free .otio document (one empty video track), for import_timeline_file. */
function buildSmokeOtio() {
  return JSON.stringify({
    OTIO_SCHEMA: 'Timeline.1',
    metadata: {},
    name: '',
    global_start_time: { OTIO_SCHEMA: 'RationalTime.1', rate: 25, value: 0 },
    tracks: {
      OTIO_SCHEMA: 'Stack.1', metadata: {}, name: '', source_range: null, effects: [], markers: [], enabled: true,
      children: [
        { OTIO_SCHEMA: 'Track.1', metadata: {}, name: 'Video 1', source_range: null, effects: [], markers: [], enabled: true, children: [], kind: 'Video' },
      ],
    },
  });
}

// ---- Lua helpers (mirror src/lua.ts: every embedded value goes through luaStr) -----------------

function luaStr(s) {
  let out = '"';
  for (const ch of String(s)) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (code < 0x20 || code === 0x7f) out += `\\${code.toString().padStart(3, '0')}`;
    else out += ch;
  }
  return `${out}"`;
}

const LUA_PRELUDE = `local pm = resolve:GetProjectManager()
local project = pm and pm:GetCurrentProject()
if not project then error("no project is open in Resolve") end
local function find_tl(id)
  local count = project:GetTimelineCount() or 0
  for i = 1, count do
    local t = project:GetTimelineByIndex(i)
    if t and t:GetUniqueId() == id then return t end
  end
  return nil
end
`;

// ---- reporting --------------------------------------------------------------------------------

const counts = { PASS: 0, FAIL: 0, SKIP: 0, INFO: 0 };
let currentStep = 'startup';

function line(status, name, detail, ms) {
  counts[status] += 1;
  const t = ms === undefined ? '' : ` (${ms} ms)`;
  console.log(`${status} ${name}${t}${detail ? `: ${detail}` : ''}`);
}

class Skip {
  constructor(reason) { this.reason = reason; }
}
class Info {
  constructor(text) { this.text = text; }
}

/** Runs one check: a returned string is the PASS detail, a thrown Error is the FAIL reason. */
async function check(name, fn) {
  currentStep = name;
  const t0 = Date.now();
  try {
    const r = await fn();
    const ms = Date.now() - t0;
    if (r instanceof Skip) { line('SKIP', name, r.reason); return false; }
    if (r instanceof Info) { line('INFO', name, r.text, ms); return true; }
    line('PASS', name, typeof r === 'string' ? r : '', ms);
    return true;
  } catch (err) {
    line('FAIL', name, err instanceof Error ? err.message : String(err), Date.now() - t0);
    return false;
  }
}

function expect(cond, message) {
  if (!cond) throw new Error(message);
}

function asList(x) {
  return Array.isArray(x) ? x : [];
}

function median(xs) {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
}

function holderCommand(pid) {
  try {
    return execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

// ---- the MCP client ---------------------------------------------------------------------------

let client;
let transport;

async function connect() {
  const serverJs = join(root, 'server', 'index.js');
  if (!existsSync(serverJs)) die(`${serverJs} is missing: run make build`);
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (k.startsWith('RLB_') && v !== undefined) env[k] = v;
  if (!env.RLB_LOG_LEVEL) env.RLB_LOG_LEVEL = 'debug';
  const outDir = join(root, '.out');
  mkdirSync(outDir, { recursive: true });
  transport = new StdioClientTransport({ command: process.execPath, args: [serverJs], env, stderr: 'pipe' });
  transport.stderr?.pipe(createWriteStream(join(outDir, 'smoke-server.log')));
  client = new Client({ name: 'rlb-smoke', version: '0.1.0' });
  await client.connect(transport);
  console.log(`server: ${process.execPath} ${serverJs} (pid ${transport.pid ?? '?'}), env ${Object.keys(env).join(' ')}, log .out/smoke-server.log`);
}

/** callTool with an explicit timeout; results are read from structuredContent only. */
async function call(name, toolArgs = {}, waitS = defaultWaitS) {
  const res = await client.callTool({ name, arguments: toolArgs }, { timeout: (waitS + 15) * 1000 });
  const data = res.structuredContent && typeof res.structuredContent === 'object' ? res.structuredContent : {};
  const first = Array.isArray(res.content) ? res.content[0] : undefined;
  const text = first && first.type === 'text' ? first.text : '';
  return { isError: res.isError === true, data, text };
}

/** run_lua that must succeed; returns the chunk's result. */
async function lua(code) {
  const r = await call('run_lua', { code, timeout_s: toolTimeoutS }, toolTimeoutS);
  if (r.isError) throw new Error(`run_lua failed: ${r.data.error ?? r.text}`);
  if (r.data.truncated === true) throw new Error(`run_lua result truncated (${r.data.result_bytes} bytes)`);
  return r.data.result;
}

// ---- status -----------------------------------------------------------------------------------

function printStatus(s) {
  const ses = s.session;
  if (ses && typeof ses === 'object') {
    const started = typeof ses.started === 'number' ? new Date(ses.started * 1000).toISOString() : '?';
    console.log(`  session: ${ses.session} state=${ses.state} pid=${ses.pid} (alive ${s.pid_alive}) started=${started} bridge="${ses.bridge}" state_dir=${ses.state_dir} (${ses.state_dir_source}) match=${s.state_dir_match}`);
  } else {
    console.log('  session: none (no session record in the channel file yet)');
  }
  console.log(`  channel: ${s.channel_file ?? 'not found'} (mtime ${s.channel_mtime ?? '?'})`);
  console.log(`  bridge_script: ${s.bridge_script?.outcome}: ${s.bridge_script?.message}`);
  console.log(`  lock: owned=${s.lock?.owned} path=${s.lock?.path}${s.lock?.holder_pid ? ` holder_pid=${s.lock.holder_pid}` : ''}`);
  const problems = asList(s.config_problems);
  console.log(`  config_problems: ${problems.length ? problems.join('; ') : 'none'}`);
  console.log(`  server: ${s.server?.name} ${s.server?.version} pid ${s.server?.pid} node ${s.server?.node}`);
}

function describeNotAlive(s) {
  let msg = `reason ${s.reason}${s.detail ? ` (${s.detail})` : ''}`;
  if (s.reason === 'lock_held') {
    const pid = s.lock?.holder_pid;
    const cmd = pid ? holderCommand(pid) : '';
    msg += `; ${s.lock?.path} was kept by pid ${pid}${cmd ? ` [${cmd}]` : ''} for longer than the wait (a long chunk elsewhere, or a stale lock whose pid is alive). Retry; if it persists, stop that server (the extension in Claude Desktop, a dev-register entry) or remove the lock file by hand`;
  } else {
    msg += `; ${s.start_instruction ?? 'start the bridge in Resolve'}`;
  }
  return msg;
}

// ---- the run ----------------------------------------------------------------------------------

const st = {
  stateDir: process.env.RLB_STATE_DIR || join(homedir(), '.davinci-resolve-lua-mcp'),
  projectName: undefined,
  smokeId: undefined,
  duplicateId: undefined,
  createId: undefined,
  binId: undefined,
  importedClipId: undefined,
  lowerThirdMediaId: undefined,
  endCardMediaId: undefined,
  bookendsTimelineId: undefined,
  fusionTemplateTimelineId: undefined,
  verticalVariantId: undefined,
  prevTimelineId: undefined,
  prevTimelineName: undefined,
  prevPage: undefined,
  jobId: undefined,
  renderDir: undefined,
};

function manualCleanup() {
  const parts = [`delete the timeline "${SMOKE_TIMELINE}"${st.smokeId ? ` (unique id ${st.smokeId})` : ''} from the Media Pool`];
  if (st.duplicateId) parts.push(`delete the timeline "${SMOKE_TIMELINE}-dup" (unique id ${st.duplicateId})`);
  if (st.createId) parts.push(`delete the timeline "${SMOKE_TIMELINE}-settings" (unique id ${st.createId})`);
  if (st.importedClipId) parts.push(`delete the imported "icon.png" Media Pool clip (unique id ${st.importedClipId})`);
  if (st.lowerThirdMediaId) parts.push(`delete the "RLB Lower Third" compound clip (unique id ${st.lowerThirdMediaId})`);
  if (st.endCardMediaId) parts.push(`delete the "RLB End Card" compound clip (unique id ${st.endCardMediaId})`);
  if (st.bookendsTimelineId) parts.push(`delete the timeline "${SMOKE_TIMELINE}-bookends" (unique id ${st.bookendsTimelineId})`);
  if (st.fusionTemplateTimelineId) parts.push(`delete the timeline "${SMOKE_TIMELINE}-fusiontpl" (unique id ${st.fusionTemplateTimelineId})`);
  if (st.verticalVariantId) parts.push(`delete the timeline "${SMOKE_TIMELINE}-vertical" (unique id ${st.verticalVariantId})`);
  if (st.binId) parts.push(`delete the "RLB_smoke_bin" Media Pool bin (unique id ${st.binId})`);
  if (st.jobId) parts.push(`remove render job ${st.jobId} from the Deliver page render queue`);
  if (st.renderDir) parts.push(`delete ${st.renderDir}`);
  if (st.prevTimelineName) parts.push(`make ${JSON.stringify(st.prevTimelineName)} the current timeline again`);
  return `Manual cleanup in Resolve: ${parts.join('; ')}`;
}

async function smoke() {
  await check('tools/list has the 49 tools', async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(JSON.stringify(names) === JSON.stringify([...TOOL_NAMES].sort()), `got ${names.length}: ${names.join(' ')}`);
    return `${names.length} tools`;
  });

  await check('scripting_api_docs AddMarker (no bridge needed)', async () => {
    const r = await call('scripting_api_docs', { query: 'AddMarker', limit: 3 }, 10);
    expect(!r.isError, r.data.error ?? r.text);
    const hits = asList(r.data.results);
    const hit = hits.find((h) => h && h.name === 'AddMarker' && typeof h.line === 'number');
    expect(hit, `no AddMarker hit among ${hits.length} results`);
    return `${hit.class ?? '?'}.AddMarker at ${hit.file}:${hit.line} (${r.data.total_matches} matches)`;
  });

  let status;
  const alive = await check('resolve_status alive', async () => {
    const r = await call('resolve_status', {}, 15);
    status = r.data;
    if (typeof status.state_dir === 'string') st.stateDir = status.state_dir;
    printStatus(status);
    expect(status.alive === true, describeNotAlive(status));
    expect(status.status_error === undefined, `status snippet failed: ${status.status_error}`);
    return `${status.product} ${status.version} (${status.is_studio ? 'Studio' : 'free'}), page ${status.current_page}, project ${JSON.stringify(status.project ?? null)}, ping ${status.ping_ms} ms`;
  });
  if (!alive) return 1;

  const repoVersion = readFileSync(join(root, 'bridge', 'resolve_mcp_bridge.lua'), 'utf8').split('\n')[0].replace(/^--\s*/, '').trim();
  const ready = await check('installed bridge script is current and the running loop has the repo version', async () => {
    const outcome = status.bridge_script?.outcome;
    expect(outcome === 'up_to_date', `self-install outcome ${outcome} (${status.bridge_script?.message}); the loop in Resolve runs an older script: relaunch Workspace > Scripts > resolve_mcp_bridge, then rerun`);
    const running = status.session?.bridge;
    expect(running === repoVersion, `running bridge is "${running}", the repo is "${repoVersion}": relaunch Workspace > Scripts > resolve_mcp_bridge`);
    expect(status.state_dir_match !== false, `the bridge uses state dir ${status.session?.state_dir}, the server ${status.state_dir}`);
    return `${repoVersion}, state dir ${st.stateDir}`;
  });
  const confirmed = await check('open project matches --project (scratch-project confirmation)', async () => {
    const open = status.project;
    expect(typeof open === 'string' && open.length > 0, 'no project is open in Resolve; open the scratch project first');
    expect(projectArg !== undefined, `pass --project ${JSON.stringify(open)} (make smoke SMOKE_PROJECT=...) to confirm that the open project may be modified: this run creates and deletes a timeline named ${SMOKE_TIMELINE} and changes the render TargetDir and CustomName`);
    expect(projectArg === open, `--project is ${JSON.stringify(projectArg)} but the open project is ${JSON.stringify(open)}; refusing`);
    st.projectName = open;
    return JSON.stringify(open);
  });
  if (!ready || !confirmed) return 1;

  await check('latency: five run_lua("return 1 + 1") round trips', async () => {
    const wall = [];
    const bridgeMs = [];
    for (let i = 0; i < 5; i += 1) {
      const t0 = Date.now();
      const r = await call('run_lua', { code: 'return 1 + 1', timeout_s: toolTimeoutS }, toolTimeoutS);
      wall.push(Date.now() - t0);
      expect(!r.isError && r.data.result === 2, `unexpected result ${JSON.stringify(r.data.result ?? r.data.error)}`);
      if (typeof r.data.ms === 'number') bridgeMs.push(r.data.ms);
    }
    return `median round trip ${median(wall)} ms (min ${Math.min(...wall)}, max ${Math.max(...wall)}); bridge-side median ${median(bridgeMs)} ms`;
  });

  await check('run_lua captures prints', async () => {
    const r = await call('run_lua', { code: 'print("hi") return true', timeout_s: toolTimeoutS }, toolTimeoutS);
    expect(!r.isError, r.data.error ?? r.text);
    expect(r.data.result === true && Array.isArray(r.data.prints) && r.data.prints[0] === 'hi', JSON.stringify(r.data));
    return `prints ${JSON.stringify(r.data.prints)}`;
  });

  await check('run_lua reports a Lua error as isError', async () => {
    const r = await call('run_lua', { code: 'error("boom")', timeout_s: toolTimeoutS }, toolTimeoutS);
    expect(r.isError === true, `no isError: ${JSON.stringify(r.data)}`);
    expect(String(r.data.error ?? '').includes('boom'), `error text ${JSON.stringify(r.data.error)}`);
    return `error ${JSON.stringify(r.data.error)}`;
  });

  let info;
  await check('get_project_info', async () => {
    const r = await call('get_project_info');
    expect(!r.isError, r.data.error ?? r.text);
    info = r.data;
    expect(info.name === st.projectName, `name ${JSON.stringify(info.name)} differs from resolve_status ${JSON.stringify(st.projectName)}`);
    st.prevPage = typeof info.current_page === 'string' ? info.current_page : undefined;
    if (info.current_timeline && typeof info.current_timeline === 'object') {
      st.prevTimelineId = info.current_timeline.unique_id;
      st.prevTimelineName = info.current_timeline.name;
    }
    return `${JSON.stringify(info.name)}: ${info.frame_rate} fps ${info.width}x${info.height}, ${info.database?.DbType} ${JSON.stringify(info.database?.DbName)}, ${info.timeline_count} timeline(s), root bin ${info.root_bin?.clips} clip(s) ${info.root_bin?.sub_bins} bin(s), current timeline ${st.prevTimelineName ? JSON.stringify(st.prevTimelineName) : 'none'}, page ${info.current_page}`;
  });

  await check('list_projects marks the open project', async () => {
    const r = await call('list_projects');
    expect(!r.isError, r.data.error ?? r.text);
    const projects = asList(r.data.projects);
    const cur = projects.find((p) => p && p.is_current === true);
    expect(cur && cur.name === st.projectName, `current project not marked (current ${JSON.stringify(r.data.current)}, ${projects.length} listed)`);
    return `${projects.length} project(s) in folder ${JSON.stringify(r.data.folder)}, current ${JSON.stringify(cur.name)}`;
  });

  await check('get_timeline_settings', async () => {
    const r = await call('get_timeline_settings');
    expect(!r.isError, r.data.error ?? r.text);
    expect(typeof r.data.timeline === 'string', `no timeline name: ${JSON.stringify(r.data)}`);
    expect(r.data.project_settings && typeof r.data.project_settings === 'object', 'no project_settings');
    expect(r.data.timeline_settings && typeof r.data.timeline_settings === 'object', 'no timeline_settings');
    return `timeline ${JSON.stringify(r.data.timeline)}, project fps ${r.data.project_settings.timelineFrameRate}, timeline fps ${r.data.timeline_settings.timelineFrameRate ?? '(project default)'}`;
  });

  await check('undo_hint reports no backup yet (fresh server process)', async () => {
    const r = await call('undo_hint');
    expect(!r.isError, r.data.error ?? r.text);
    expect(r.data.has_backup === false && r.data.last_backup === null, `expected no backup yet: ${JSON.stringify(r.data)}`);
    return r.data.advice;
  });

  const noClash = await check(`list_timelines and no pre-existing ${SMOKE_TIMELINE}`, async () => {
    const r = await call('list_timelines');
    expect(!r.isError, r.data.error ?? r.text);
    const tls = asList(r.data.timelines);
    const clash = tls.find((t) => t && t.name === SMOKE_TIMELINE);
    expect(!clash, `a timeline named ${SMOKE_TIMELINE} already exists (unique id ${clash?.unique_id}); delete it by hand in Resolve, this script never touches a timeline it did not create`);
    expect(tls.length === info.timeline_count, `${tls.length} listed, get_project_info said ${info.timeline_count}`);
    return `${tls.length} timeline(s), current ${JSON.stringify(r.data.current_unique_id ?? null)}`;
  });
  if (!noClash) return 1;

  let code = 0;
  try {
    const created = await check(`create timeline ${SMOKE_TIMELINE} (CreateEmptyTimeline)`, async () => {
      const r = await lua(`${LUA_PRELUDE}local mp = project:GetMediaPool()
if not mp then error("GetMediaPool returned nil") end
local tl = mp:CreateEmptyTimeline(${luaStr(SMOKE_TIMELINE)})
if not tl then error("CreateEmptyTimeline returned nil") end
local cur = project:GetCurrentTimeline()
return { name = tl:GetName(), unique_id = tl:GetUniqueId(), start_frame = tl:GetStartFrame(), end_frame = tl:GetEndFrame(),
  is_current = (cur ~= nil and cur:GetUniqueId() == tl:GetUniqueId()), page = resolve:GetCurrentPage() }`);
      expect(r && typeof r.unique_id === 'string' && r.unique_id.length > 0, `unexpected result ${JSON.stringify(r)}`);
      st.smokeId = r.unique_id;
      expect(r.name === SMOKE_TIMELINE, `name ${JSON.stringify(r.name)}`);
      expect(r.is_current === true, 'the new timeline is not the current one (measured: a new timeline becomes current)');
      return `unique id ${r.unique_id}, frames ${r.start_frame}..${r.end_frame}, current, page ${r.page}`;
    });
    if (!created) return 1;

    await check('backup_project writes a timestamped .drp', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'bridge-smoke-backup-'));
      try {
        const r = await call('backup_project', { output_dir: dir }, 60);
        expect(!r.isError, r.data.error ?? r.text);
        expect(typeof r.data.file_path === 'string' && existsSync(r.data.file_path), `no file at ${JSON.stringify(r.data.file_path)}`);
        expect(r.data.project === st.projectName, `backed up project ${JSON.stringify(r.data.project)}, expected ${JSON.stringify(st.projectName)}`);
        return `${r.data.file_path} (with_stills_and_luts ${r.data.with_stills_and_luts})`;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    await check('undo_hint reflects the backup just made', async () => {
      const r = await call('undo_hint');
      expect(!r.isError, r.data.error ?? r.text);
      expect(r.data.has_backup === true && r.data.last_backup && r.data.last_backup.project === st.projectName, `expected a backup recorded: ${JSON.stringify(r.data)}`);
      return r.data.advice;
    });

    await check('import_timeline_file dry_run previews a minimal .otio without leaving a timeline behind', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'bridge-smoke-import-'));
      try {
        const file = join(dir, 'RLB_smoke_import.otio');
        writeFileSync(file, buildSmokeOtio());
        const r = await call('import_timeline_file', { file_path: file, timeline_name: 'RLB_smoke_import', dry_run: true });
        expect(!r.isError, r.data.error ?? r.text);
        expect(r.data.dry_run === true, `dry_run ${r.data.dry_run}`);
        expect(r.data.unique_id === undefined, `dry_run left a unique_id: ${JSON.stringify(r.data.unique_id)}`);
        expect(r.data.linked_count === 0 && r.data.missing_count === 0, `expected an empty timeline: ${JSON.stringify(r.data)}`);
        const tls = await call('list_timelines');
        expect(!tls.isError, tls.data.error ?? tls.text);
        expect(!asList(tls.data.timelines).some((t) => t.name === 'RLB_smoke_import'), 'dry_run left RLB_smoke_import behind');
        expect(tls.data.current_unique_id === st.smokeId, `current timeline was not restored: ${tls.data.current_unique_id}`);
        return `dry_run true, linked_count 0, missing_count 0, ${SMOKE_TIMELINE} still current`;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    await check('import_timeline_file refuses without confirm or dry_run', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'bridge-smoke-import-'));
      try {
        const file = join(dir, 'RLB_smoke_import.otio');
        writeFileSync(file, buildSmokeOtio());
        const r = await call('import_timeline_file', { file_path: file });
        expect(r.isError === true, `not refused: ${JSON.stringify(r.data)}`);
        expect(/confirm=true/.test(String(r.data.error)), `error text ${JSON.stringify(r.data.error)}`);
        return String(r.data.error);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    let importedTimelineId;
    await check('import_timeline_file with confirm=true creates RLB_smoke_import, then clean up', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'bridge-smoke-import-'));
      try {
        const file = join(dir, 'RLB_smoke_import.otio');
        writeFileSync(file, buildSmokeOtio());
        const r = await call('import_timeline_file', { file_path: file, timeline_name: 'RLB_smoke_import', confirm: true });
        expect(!r.isError, r.data.error ?? r.text);
        expect(r.data.dry_run === false, `dry_run ${r.data.dry_run}`);
        expect(typeof r.data.unique_id === 'string' && r.data.unique_id.length > 0, `no unique_id: ${JSON.stringify(r.data)}`);
        importedTimelineId = r.data.unique_id;
        const tls = await call('list_timelines');
        expect(!tls.isError, tls.data.error ?? tls.text);
        expect(asList(tls.data.timelines).some((t) => t.unique_id === importedTimelineId), `RLB_smoke_import not listed: ${JSON.stringify(tls.data.timelines)}`);
        return `unique id ${importedTimelineId}, became_current ${r.data.became_current}, linked_count ${r.data.linked_count}, missing_count ${r.data.missing_count}`;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
    if (importedTimelineId) {
      await check('import_timeline_file cleanup: delete RLB_smoke_import, restore bridge-smoke as current', async () => {
        const r = await lua(`${LUA_PRELUDE}local mp = project:GetMediaPool()
if not mp then error("GetMediaPool returned nil") end
local tl = find_tl(${luaStr(importedTimelineId)})
if not tl then error("RLB_smoke_import not found by unique id") end
local deleted = mp:DeleteTimelines({ tl })
local smoke_tl = find_tl(${luaStr(st.smokeId)})
local restored = smoke_tl and project:SetCurrentTimeline(smoke_tl)
return { deleted = deleted, restored = restored }`);
        expect(r.deleted === true, `DeleteTimelines returned ${JSON.stringify(r.deleted)}`);
        expect(r.restored === true, `SetCurrentTimeline(${SMOKE_TIMELINE}) returned ${JSON.stringify(r.restored)}`);
        return `deleted RLB_smoke_import, ${SMOKE_TIMELINE} current again`;
      });
    }

    await check('duplicate_timeline refuses without confirm', async () => {
      const r = await call('duplicate_timeline', { new_name: `${SMOKE_TIMELINE}-dup` });
      expect(r.isError === true, `not refused: ${JSON.stringify(r.data)}`);
      expect(/confirm/i.test(String(r.data.error)), `error text ${JSON.stringify(r.data.error)}`);
      return String(r.data.error);
    });

    await check(`duplicate_timeline ${SMOKE_TIMELINE} with confirm=true`, async () => {
      const r = await call('duplicate_timeline', { new_name: `${SMOKE_TIMELINE}-dup`, confirm: true });
      expect(!r.isError, r.data.error ?? r.text);
      expect(typeof r.data.unique_id === 'string' && r.data.unique_id.length > 0, `unexpected result ${JSON.stringify(r.data)}`);
      st.duplicateId = r.data.unique_id;
      expect(r.data.name === `${SMOKE_TIMELINE}-dup`, `name ${JSON.stringify(r.data.name)}`);
      return `source ${JSON.stringify(r.data.source)}, unique id ${r.data.unique_id}, became_current ${r.data.became_current}`;
    });

    await check('create_timeline refuses without confirm', async () => {
      const r = await call('create_timeline', { name: `${SMOKE_TIMELINE}-settings` });
      expect(r.isError === true, `not refused: ${JSON.stringify(r.data)}`);
      expect(/confirm/i.test(String(r.data.error)), `error text ${JSON.stringify(r.data.error)}`);
      return String(r.data.error);
    });

    await check(`create_timeline ${SMOKE_TIMELINE}-settings with custom frame rate/resolution`, async () => {
      const r = await call('create_timeline', { name: `${SMOKE_TIMELINE}-settings`, frame_rate: 23.976, width: 3840, height: 2160, confirm: true });
      expect(!r.isError, r.data.error ?? r.text);
      expect(typeof r.data.unique_id === 'string' && r.data.unique_id.length > 0, `unexpected result ${JSON.stringify(r.data)}`);
      st.createId = r.data.unique_id;
      // Resolve can refuse a frame-rate/resolution combo outright (project-dependent, measured); the
      // tool must still report that cleanly rather than throw, which is what this checks.
      if (r.data.settings_applied !== true) return new Info(`Resolve rejected the custom settings: ${r.data.settings_error}`);
      return `unique id ${r.data.unique_id}, became_current ${r.data.became_current}, settings_applied true`;
    });

    let content = 'none';
    await check(`content on ${SMOKE_TIMELINE} (generator, else a root-bin clip)`, async () => {
      const r = await lua(`${LUA_PRELUDE}local id = ${luaStr(st.smokeId)}
local tl = find_tl(id)
if not tl then error("bridge-smoke not found by unique id") end
local cur = project:GetCurrentTimeline()
if not cur or cur:GetUniqueId() ~= id then
  if not project:SetCurrentTimeline(tl) then error("SetCurrentTimeline returned false") end
end
local function items() return #(tl:GetItemListInTrack("video", 1) or {}) end
local r = { before = items(), path = "none", video_tracks = tl:GetTrackCount("video") }
local okg, gen = pcall(function() return tl:InsertGeneratorIntoTimeline("Solid Color") end)
r.generator_call_ok = okg
if okg then r.generator_returned_item = (gen ~= nil) else r.generator_error = tostring(gen) end
r.after_generator = items()
if r.after_generator > r.before then
  r.path = "generator"
else
  local mp = project:GetMediaPool()
  local clips = mp:GetRootFolder():GetClipList() or {}
  r.root_clips = #clips
  local pick, fallback = nil, nil
  for i = 1, #clips do
    local p = clips[i]:GetClipProperty() or {}
    local t = p["Type"] or ""
    if t ~= "Timeline" then
      if not pick and string.find(t, "Video", 1, true) then pick = clips[i]; r.clip = p["Clip Name"] or clips[i]:GetName(); r.clip_type = t end
      if not fallback then fallback = clips[i]; r.fallback_clip = p["Clip Name"] or clips[i]:GetName(); r.fallback_type = t end
    end
  end
  if not pick and fallback then pick = fallback; r.clip = r.fallback_clip; r.clip_type = r.fallback_type end
  if pick then
    local cur2 = project:GetCurrentTimeline()
    if not cur2 or cur2:GetUniqueId() ~= id then error("the current timeline is not bridge-smoke; refusing to append") end
    local added = mp:AppendToTimeline({ { mediaPoolItem = pick } }) or {}
    r.appended = #added
    r.after_clip = items()
    if r.after_clip > r.before then r.path = "clip" end
  end
end
r.start_frame = tl:GetStartFrame()
r.end_frame = tl:GetEndFrame()
return r`);
      content = r.path;
      const gen = r.generator_call_ok ? (r.after_generator > r.before ? 'inserted an item' : `returned ${r.generator_returned_item ? 'an item' : 'nil'} but the track stayed empty`) : `threw ${r.generator_error}`;
      if (r.path === 'none') {
        return new Skip(`no content could be added (InsertGeneratorIntoTimeline("Solid Color") ${gen}; root bin has ${r.root_clips} clip(s)${r.clip ? `, AppendToTimeline of ${JSON.stringify(r.clip)} added ${r.appended} item(s)` : ''}); the marker and render checks are skipped`);
      }
      const via = r.path === 'generator' ? `Solid Color generator` : `AppendToTimeline of ${JSON.stringify(r.clip)} (${r.clip_type}, ${r.appended} item(s))`;
      return `${via}; video items ${r.before} -> ${r.path === 'generator' ? r.after_generator : r.after_clip}; frames ${r.start_frame}..${r.end_frame}; generator call ${gen}`;
    });
    const hasContent = content !== 'none';

    await check('set_timeline_format refuses without confirm', async () => {
      const r = await call('set_timeline_format', { width: 1280, height: 720 });
      expect(r.isError === true, `not refused: ${JSON.stringify(r.data)}`);
      expect(/confirm/i.test(String(r.data.error)), `error text ${JSON.stringify(r.data.error)}`);
      return String(r.data.error);
    });
    await check(`set_timeline_format on ${SMOKE_TIMELINE} (measurement: Resolve may accept or refuse 1280x720)`, async () => {
      const r = await call('set_timeline_format', { width: 1280, height: 720, confirm: true });
      if (r.isError) return new Info(`Resolve refused the resolution change: ${r.data.error}`);
      return `before ${JSON.stringify(r.data.before)} -> after ${JSON.stringify(r.data.after)}`;
    });

    await check('set_cinematic_crop refuses without confirm', async () => {
      const r = await call('set_cinematic_crop', { ratio: '2.39', mode: 'bars' });
      expect(r.isError === true, `not refused: ${JSON.stringify(r.data)}`);
      expect(/confirm=true/.test(String(r.data.error)), `error text ${JSON.stringify(r.data.error)}`);
    });
    await check('set_cinematic_crop bars narrows via Timeline:SetOutputBlanking', async () => {
      const r = await call('set_cinematic_crop', { ratio: '2.39', mode: 'bars', confirm: true });
      expect(!r.isError, r.data.error ?? r.text);
      expect(r.data.target_height < r.data.height, `target_height ${r.data.target_height} not under height ${r.data.height}`);
      expect(r.data.blanking_top + r.data.blanking_bottom + r.data.target_height === r.data.height, `blanking ${r.data.blanking_top}+${r.data.blanking_bottom}+${r.data.target_height} != ${r.data.height}`);
      return `${r.data.width}x${r.data.height} -> target_height ${r.data.target_height}, blanking top ${r.data.blanking_top} bottom ${r.data.blanking_bottom}`;
    });
    await check('set_cinematic_crop native narrows the timeline resolution and sets Scaling on video items', async () => {
      const r = await call('set_cinematic_crop', { ratio: '1.85', mode: 'native', confirm: true });
      expect(!r.isError, r.data.error ?? r.text);
      expect(String(r.data.after.timelineResolutionHeight) === String(r.data.target_height), `after.timelineResolutionHeight ${r.data.after.timelineResolutionHeight}, expected ${r.data.target_height}`);
      return `${r.data.before.timelineResolutionHeight} -> ${r.data.after.timelineResolutionHeight}; items_updated ${JSON.stringify(r.data.items_updated)}, items_failed ${JSON.stringify(r.data.items_failed)}`;
    });
    await check('set_cinematic_crop refuses a ratio that would not narrow the already-narrowed timeline further', async () => {
      const r = await call('set_cinematic_crop', { ratio: '1.85', mode: 'native', confirm: true });
      expect(r.isError === true, `not refused: ${JSON.stringify(r.data)}`);
      expect(/already narrower than or equal/.test(String(r.data.error)), `error text ${JSON.stringify(r.data.error)}`);
    });

    await check('list_luts finds LUT files under the system/user folders, with query filtering and pagination', async () => {
      const r = await call('list_luts', {});
      expect(!r.isError, r.data.error ?? r.text);
      expect(typeof r.data.system_dir_exists === 'boolean', `system_dir_exists ${r.data.system_dir_exists}`);
      expect(typeof r.data.user_dir_exists === 'boolean', `user_dir_exists ${r.data.user_dir_exists}`);
      expect(Array.isArray(r.data.luts), `luts ${JSON.stringify(r.data.luts)}`);
      expect(r.data.total >= r.data.luts.length, `total ${r.data.total} < returned ${r.data.luts.length}`);
      const noMatch = await call('list_luts', { query: 'RLB_no_such_lut_xyz' });
      expect(noMatch.data.total === 0, `expected 0, got ${noMatch.data.total}`);
      return `system_dir_exists ${r.data.system_dir_exists} (${r.data.luts.length}/${r.data.total} returned), user_dir_exists ${r.data.user_dir_exists}`;
    });

    if (hasContent) {
      await check('capture_frame writes a still image', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'bridge-smoke-capture-'));
        try {
          const file = join(dir, 'still.png');
          const r = await call('capture_frame', { output_path: file }, 60);
          expect(!r.isError, r.data.error ?? r.text);
          expect(existsSync(file), `no file at ${JSON.stringify(file)}`);
          expect(r.data.timeline === SMOKE_TIMELINE, `timeline ${JSON.stringify(r.data.timeline)}`);
          return `${r.data.file_path} at timecode ${r.data.timecode}`;
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      });

      await check('capture_frame seeks to a timecode first', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'bridge-smoke-capture-'));
        try {
          const file = join(dir, 'still.png');
          const startTc = await lua(`${LUA_PRELUDE}local id = ${luaStr(st.smokeId)}
local tl = find_tl(id)
if not tl then error("bridge-smoke not found by unique id") end
return tl:GetStartTimecode()`);
          const r = await call('capture_frame', { output_path: file, timecode: startTc }, 60);
          expect(!r.isError, r.data.error ?? r.text);
          expect(r.data.seek_applied === true && r.data.timecode === startTc, `seek_applied ${r.data.seek_applied}, timecode ${JSON.stringify(r.data.timecode)}, expected ${JSON.stringify(startTc)}`);
          expect(existsSync(file), `no file at ${JSON.stringify(file)}`);
          return `seeked to ${startTc}, ${r.data.file_path}`;
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      });
    } else {
      line('SKIP', 'capture_frame', `no content on ${SMOKE_TIMELINE}`);
    }

    const binCreated = await check('create_bin RLB_smoke_bin', async () => {
      const r = await call('create_bin', { name: 'RLB_smoke_bin' });
      expect(!r.isError, r.data.error ?? r.text);
      expect(r.data.created === true, `expected a new bin, created ${r.data.created}`);
      st.binId = r.data.unique_id;
      return `${r.data.bin_path} (unique id ${r.data.unique_id})`;
    });
    if (binCreated) {
      await check('create_bin is idempotent (same name, same parent)', async () => {
        const r = await call('create_bin', { name: 'RLB_smoke_bin' });
        expect(!r.isError, r.data.error ?? r.text);
        expect(r.data.created === false && r.data.unique_id === st.binId, `created ${r.data.created}, unique_id ${r.data.unique_id}`);
        return `found existing, unique id ${r.data.unique_id}`;
      });
    }

    if (binCreated) {
      await check('import_media imports icon.png into RLB_smoke_bin', async () => {
        const r = await call('import_media', { file_paths: [join(root, 'icon.png')], bin_path: '/RLB_smoke_bin' });
        expect(!r.isError, r.data.error ?? r.text);
        expect(r.data.imported_count === 1, `imported_count ${r.data.imported_count}`);
        const item = asList(r.data.imported)[0];
        expect(item && typeof item.unique_id === 'string', `no imported item: ${JSON.stringify(r.data.imported)}`);
        st.importedClipId = item.unique_id;
        return `${JSON.stringify(item.name)} (unique id ${item.unique_id}, type ${item.type})`;
      });
      await check('find_clip finds icon.png by filename substring, recursively from the root', async () => {
        const r = await call('find_clip', { query: 'icon', mode: 'filename' });
        expect(!r.isError, r.data.error ?? r.text);
        const match = asList(r.data.clips).find((c) => c.unique_id === st.importedClipId);
        expect(match, `icon.png not found: ${JSON.stringify(r.data.clips)}`);
        expect(match.bin_path === '/RLB_smoke_bin', `bin_path ${match.bin_path}`);
        return `total ${r.data.total}, found at ${match.bin_path}, file_name ${JSON.stringify(match.file_name)}`;
      });
      await check('find_clip returns no match for an unused query', async () => {
        const r = await call('find_clip', { query: 'RLB_no_such_clip_query', mode: 'filename' });
        expect(!r.isError, r.data.error ?? r.text);
        expect(r.data.total === 0, `total ${r.data.total}`);
      });
    }

    if (hasContent && st.importedClipId) {
      await check('append_clips appends the imported clip to bridge-smoke V1', async () => {
        const r = await call('append_clips', { clips: [{ unique_id: st.importedClipId }], track_index: 1 });
        expect(!r.isError, r.data.error ?? r.text);
        expect(r.data.appended === 1, `appended ${r.data.appended}`);
        const item = asList(r.data.items)[0];
        return `${r.data.appended} item(s), ${JSON.stringify(item?.name)} ${item?.start}..${item?.end}`;
      });
      await check('append_clips refuses an out-of-range video track', async () => {
        const r = await call('append_clips', { clips: [{ unique_id: st.importedClipId }], track_index: 99 });
        expect(r.isError === true, `not refused: ${JSON.stringify(r.data)}`);
        expect(/does not exist/.test(String(r.data.error)), `error text ${JSON.stringify(r.data.error)}`);
      });
      let appendedItemId;
      await check('trim_timeline_item requires confirm, then shortens the appended item', async () => {
        const items = await call('get_timeline_items', { track_type: 'video', track_index: 1, offset: 0, limit: 500 });
        expect(!items.isError, items.data.error ?? items.text);
        const appended = asList(items.data.items).find((it) => it.media_pool_item_id === st.importedClipId);
        expect(appended && typeof appended.unique_id === 'string', `appended item not found: ${JSON.stringify(items.data.items)}`);
        appendedItemId = appended.unique_id;
        const refused = await call('trim_timeline_item', { unique_id: appendedItemId, end_frame: appended.end - 10 });
        expect(refused.isError === true, `not refused: ${JSON.stringify(refused.data)}`);
        expect(/confirm=true/.test(String(refused.data.error)), `error text ${JSON.stringify(refused.data.error)}`);
        const r = await call('trim_timeline_item', { unique_id: appendedItemId, end_frame: appended.end - 10, confirm: true });
        expect(!r.isError, r.data.error ?? r.text);
        expect(r.data.end === appended.end - 10, `end ${r.data.end}, expected ${appended.end - 10}`);
        return `${JSON.stringify(r.data.before)} -> start ${r.data.start}, end ${r.data.end}, duration ${r.data.duration}`;
      });
      await check('trim_timeline_item surfaces an unknown unique_id', async () => {
        const r = await call('trim_timeline_item', { unique_id: 'RLB_no_such_item', start_frame: 0, confirm: true });
        expect(r.isError === true, `not an error: ${JSON.stringify(r.data)}`);
        expect(/not found by unique_id/.test(String(r.data.error)), `error text ${JSON.stringify(r.data.error)}`);
      });
      await check('set_clip_properties requires at least one property, then sets zoom/crop/opacity on the appended item', async () => {
        const noProps = await call('set_clip_properties', { unique_id: appendedItemId });
        expect(noProps.isError === true, `not refused: ${JSON.stringify(noProps.data)}`);
        expect(/at least one property/.test(String(noProps.data.error)), `error text ${JSON.stringify(noProps.data.error)}`);
        const r = await call('set_clip_properties', { unique_id: appendedItemId, zoom_x: 50, crop_left: 200, cropping_enabled: true, opacity: 60 });
        expect(!r.isError, r.data.error ?? r.text);
        expect(r.data.after.ZoomX === 50, `ZoomX ${r.data.after.ZoomX}`);
        // Measurement: at some resolutions (e.g. after set_cinematic_crop's native mode changed the
        // timeline's own resolution) Resolve echoes CropLeft back with float noise (200.00000000000003
        // rather than exactly 200), so this tolerates a tiny epsilon instead of exact equality.
        expect(Math.abs(r.data.after.CropLeft - 200) < 1e-6, `CropLeft ${r.data.after.CropLeft}`);
        expect(r.data.after.Opacity === 60, `Opacity ${r.data.after.Opacity}`);
        return `ZoomX ${r.data.before.ZoomX} -> ${r.data.after.ZoomX}, CropLeft ${r.data.before.CropLeft} -> ${r.data.after.CropLeft}, Opacity ${r.data.before.Opacity} -> ${r.data.after.Opacity}`;
      });
      await check('set_clip_properties surfaces an unknown unique_id', async () => {
        const r = await call('set_clip_properties', { unique_id: 'RLB_no_such_item', opacity: 50 });
        expect(r.isError === true, `not an error: ${JSON.stringify(r.data)}`);
        expect(/not found by unique_id/.test(String(r.data.error)), `error text ${JSON.stringify(r.data.error)}`);
      });
      await check('set_clip_color sets then clears the colour of the appended item', async () => {
        const r = await call('set_clip_color', { unique_ids: [appendedItemId], color: 'Orange' });
        expect(!r.isError, r.data.error ?? r.text);
        expect(JSON.stringify(r.data.changed) === JSON.stringify([appendedItemId]), `changed ${JSON.stringify(r.data.changed)}`);
        const cleared = await call('set_clip_color', { unique_ids: [appendedItemId], color: 'None' });
        expect(!cleared.isError, cleared.data.error ?? cleared.text);
        return `Orange -> changed ${JSON.stringify(r.data.changed)}; then cleared -> ${JSON.stringify(cleared.data.changed)}`;
      });
      await check('set_clip_color surfaces an unknown unique_id', async () => {
        const r = await call('set_clip_color', { unique_ids: ['RLB_no_such_item'], color: 'Orange' });
        expect(r.isError === true, `not an error: ${JSON.stringify(r.data)}`);
        expect(/not found by unique_id/.test(String(r.data.error)), `error text ${JSON.stringify(r.data.error)}`);
      });
      await check('set_clips_enabled disables then re-enables the appended item', async () => {
        const off = await call('set_clips_enabled', { unique_ids: [appendedItemId], enabled: false });
        expect(!off.isError, off.data.error ?? off.text);
        expect(JSON.stringify(off.data.changed) === JSON.stringify([appendedItemId]), `changed ${JSON.stringify(off.data.changed)}`);
        const on = await call('set_clips_enabled', { unique_ids: [appendedItemId], enabled: true });
        expect(!on.isError, on.data.error ?? on.text);
        return `disabled -> changed ${JSON.stringify(off.data.changed)}; re-enabled -> changed ${JSON.stringify(on.data.changed)}`;
      });
      await check('set_clips_enabled surfaces an unknown unique_id', async () => {
        const r = await call('set_clips_enabled', { unique_ids: ['RLB_no_such_item'], enabled: false });
        expect(r.isError === true, `not an error: ${JSON.stringify(r.data)}`);
        expect(/not found by unique_id/.test(String(r.data.error)), `error text ${JSON.stringify(r.data.error)}`);
      });
      await check('add_overlay refuses without confirm and surfaces an out-of-range video track', async () => {
        const refused = await call('add_overlay', { media_unique_id: st.importedClipId, track_index: 1, start_frame: 100000, duration_frames: 24, confirm: false });
        expect(refused.isError === true, `not refused: ${JSON.stringify(refused.data)}`);
        expect(/confirm=true/.test(String(refused.data.error)), `error text ${JSON.stringify(refused.data.error)}`);
        const badTrack = await call('add_overlay', { media_unique_id: st.importedClipId, track_index: 99, start_frame: 100000, duration_frames: 24, confirm: true });
        expect(badTrack.isError === true, `not refused: ${JSON.stringify(badTrack.data)}`);
        expect(/does not exist/.test(String(badTrack.data.error)), `error text ${JSON.stringify(badTrack.data.error)}`);
      });
      let overlayItemId;
      let titleItemId;
      await check('add_overlay places the clip on V1 far past existing content, in Screen mode at 70% opacity', async () => {
        const r = await call('add_overlay', {
          media_unique_id: st.importedClipId, track_index: 1, start_frame: 100000, duration_frames: 24,
          composite_mode: 'Screen', opacity: 70, confirm: true,
        });
        expect(!r.isError, r.data.error ?? r.text);
        expect(r.data.start === 100000, `start ${r.data.start}`);
        expect(r.data.end === 100024, `end ${r.data.end}`);
        expect(r.data.properties.CompositeMode === 5, `CompositeMode ${r.data.properties.CompositeMode}`);
        expect(r.data.properties.Opacity === 70, `Opacity ${r.data.properties.Opacity}`);
        overlayItemId = r.data.unique_id;
        return `${JSON.stringify(r.data.name)} at ${r.data.start}..${r.data.end}, CompositeMode ${r.data.properties.CompositeMode}, Opacity ${r.data.properties.Opacity}`;
      });
      await check('add_overlay surfaces an unknown media_unique_id', async () => {
        const r = await call('add_overlay', { media_unique_id: 'RLB_no_such_media', track_index: 1, start_frame: 100000, duration_frames: 24, confirm: true });
        expect(r.isError === true, `not an error: ${JSON.stringify(r.data)}`);
        expect(/not found by unique_id/.test(String(r.data.error)), `error text ${JSON.stringify(r.data.error)}`);
      });

      await check('apply_cdl sets slope/offset/power/saturation on node 1, echoed back as CDL-formatted strings, then resets to identity', async () => {
        const r = await call('apply_cdl', {
          unique_ids: [appendedItemId], node_index: 1,
          slope: [1.1, 0.9, 1.0], offset: [0.05, 0, -0.02], power: [1, 1, 1], saturation: 1.1,
        });
        expect(!r.isError, r.data.error ?? r.text);
        expect(JSON.stringify(r.data.changed) === JSON.stringify([appendedItemId]), `changed ${JSON.stringify(r.data.changed)}`);
        expect(r.data.slope === '1.100000 0.900000 1.000000', `slope ${r.data.slope}`);
        const identity = await call('apply_cdl', { unique_ids: [appendedItemId], node_index: 1, slope: [1, 1, 1], offset: [0, 0, 0], power: [1, 1, 1], saturation: 1 });
        expect(!identity.isError, identity.data.error ?? identity.text);
        return `node 1 CDL set to slope ${r.data.slope}, saturation ${r.data.saturation}, then reset to identity`;
      });

      let smokeLut;
      await check('apply_lut finds a LUT via list_luts and sets/clears it on node 1, or skips if none is installed', async () => {
        const found = await call('list_luts', { limit: 1 });
        if (found.isError || found.data.luts.length === 0) return new Info('no LUT installed on this machine to test with');
        smokeLut = found.data.luts[0].path;
        const r = await call('apply_lut', { unique_ids: [appendedItemId], node_index: 1, lut_path: smokeLut });
        expect(!r.isError, r.data.error ?? r.text);
        expect(JSON.stringify(r.data.changed) === JSON.stringify([appendedItemId]), `changed ${JSON.stringify(r.data.changed)}`);
        const cleared = await call('apply_lut', { unique_ids: [appendedItemId], node_index: 1, lut_path: '' });
        expect(!cleared.isError, cleared.data.error ?? cleared.text);
        return `applied then cleared ${JSON.stringify(smokeLut)}`;
      });
      await check('apply_lut surfaces an out-of-range node_index as a per-item failure, not an error', async () => {
        const r = await call('apply_lut', { unique_ids: [appendedItemId], node_index: 99, lut_path: '' });
        expect(!r.isError, r.data.error ?? r.text);
        expect(r.data.failed.length === 1, `failed ${JSON.stringify(r.data.failed)}`);
        expect(/does not exist/.test(r.data.failed[0].error), `error ${JSON.stringify(r.data.failed[0])}`);
      });

      await check('manage_grade_versions lists, adds a version, loads back to the baseline, then deletes the added one', async () => {
        const list0 = await call('manage_grade_versions', { unique_id: appendedItemId, action: 'list' });
        expect(!list0.isError, list0.data.error ?? list0.text);
        const baseline = list0.data.versions[0];
        const added = await call('manage_grade_versions', { unique_id: appendedItemId, action: 'add', version_name: 'RLB_smoke_version' });
        expect(!added.isError, added.data.error ?? added.text);
        expect(added.data.versions.includes('RLB_smoke_version'), `versions ${JSON.stringify(added.data.versions)}`);
        // Measured (docs/api-inventory.md, Phase 5): DeleteVersionByName fails on the currently
        // active/loaded version, so load a different one first.
        const loadedBack = await call('manage_grade_versions', { unique_id: appendedItemId, action: 'load', version_name: baseline });
        expect(!loadedBack.isError, loadedBack.data.error ?? loadedBack.text);
        const deleted = await call('manage_grade_versions', { unique_id: appendedItemId, action: 'delete', version_name: 'RLB_smoke_version' });
        expect(!deleted.isError, deleted.data.error ?? deleted.text);
        expect(!deleted.data.versions.includes('RLB_smoke_version'), `versions still has it: ${JSON.stringify(deleted.data.versions)}`);
        return `added, loaded back to ${JSON.stringify(baseline)}, deleted`;
      });

      await check('copy_grade copies the appended item onto the overlay item', async () => {
        const r = await call('copy_grade', { source_unique_id: appendedItemId, target_unique_ids: [overlayItemId] });
        expect(!r.isError, r.data.error ?? r.text);
        return `copied onto ${JSON.stringify(r.data.target_unique_ids)}`;
      });

      await check('apply_look: ApplyGradeFromDRX on a missing .drx path (measurement)', async () => {
        const r = await call('apply_look', { unique_ids: [appendedItemId], drx_path: '/RLB/no/such/look.drx', grade_mode: 'none', keyframe_mode: 'ALL' });
        expect(!r.isError, r.data.error ?? r.text);
        expect(r.data.failed.length === 1, `failed ${JSON.stringify(r.data.failed)}`);
        expect(r.data.failed[0].error === 'ApplyGradeFromDRX returned false', `error ${JSON.stringify(r.data.failed[0])}`);
        return 'a missing .drx path is a clean per-item failure, not a throw';
      });

      await check('reset_grades refuses without confirm, then resets node 1 back to identity', async () => {
        const refused = await call('reset_grades', { unique_ids: [appendedItemId] });
        expect(refused.isError === true, `not refused: ${JSON.stringify(refused.data)}`);
        expect(/confirm=true/.test(String(refused.data.error)), `error text ${JSON.stringify(refused.data.error)}`);
        const r = await call('reset_grades', { unique_ids: [appendedItemId], confirm: true });
        expect(!r.isError, r.data.error ?? r.text);
        expect(JSON.stringify(r.data.changed) === JSON.stringify([appendedItemId]), `changed ${JSON.stringify(r.data.changed)}`);
      });

      await check('add_title refuses without confirm, then ripple-inserts a Fusion title at the timeline start', async () => {
        const info = await call('get_project_info');
        expect(!info.isError, info.data.error ?? info.text);
        const startTc = info.data.current_timeline.start_timecode;
        const refused = await call('add_title', { text: 'RLB smoke title', timecode: startTc });
        expect(refused.isError === true, `not refused: ${JSON.stringify(refused.data)}`);
        expect(/confirm=true/.test(String(refused.data.error)), `error text ${JSON.stringify(refused.data.error)}`);
        const r = await call('add_title', {
          text: 'RLB smoke title',
          timecode: startTc,
          style: 'Text+',
          font: 'Arial',
          color: { r: 1, g: 1, b: 1 },
          size: 0.1,
          duration_s: 1,
          confirm: true,
        });
        expect(!r.isError, r.data.error ?? r.text);
        expect(r.data.name === 'Text+', `name ${JSON.stringify(r.data.name)}`);
        titleItemId = r.data.unique_id;
        return `inserted at ${startTc}, unique_id ${r.data.unique_id}, duration ${r.data.duration}`;
      });

      let logoItemId;
      await check('add_logo refuses without confirm, then places icon.png bottom-right on V1 far past existing content', async () => {
        const refused = await call('add_logo', { media_unique_id: st.importedClipId, track_index: 1, start_frame: 150000, duration_frames: 24 });
        expect(refused.isError === true, `not refused: ${JSON.stringify(refused.data)}`);
        expect(/confirm=true/.test(String(refused.data.error)), `error text ${JSON.stringify(refused.data.error)}`);
        // Measured (docs/api-inventory.md, Phase 6): an explicit start_frame/duration_frames is used here
        // rather than the "whole current timeline" default, which would stretch across and overwrite every
        // other item already placed on V1 by the earlier checks (the same overwrite behaviour SetEnd/SetStart
        // has everywhere else in this project, e.g. trim_timeline_item).
        const r = await call('add_logo', {
          media_unique_id: st.importedClipId,
          track_index: 1,
          corner: 'bottom-right',
          margin_pct: 4,
          width_pct: 10,
          opacity: 80,
          start_frame: 150000,
          duration_frames: 24,
          confirm: true,
        });
        expect(!r.isError, r.data.error ?? r.text);
        expect(r.data.pan > 0 && r.data.tilt < 0, `pan/tilt for bottom-right: ${r.data.pan}, ${r.data.tilt}`);
        logoItemId = r.data.unique_id;
        return `placed unique_id ${r.data.unique_id}, zoom ${r.data.zoom}, pan ${r.data.pan}, tilt ${r.data.tilt}, rendered ${r.data.rendered_width}x${r.data.rendered_height}`;
      });

      let lowerThirdItemId;
      await check('add_lower_third refuses without confirm, then builds a scratch-timeline compound clip and places it on V1 far past existing content', async () => {
        const refused = await call('add_lower_third', { text: 'RLB smoke lower third', track_index: 1, start_frame: 150024, duration_frames: 50 });
        expect(refused.isError === true, `not refused: ${JSON.stringify(refused.data)}`);
        expect(/confirm=true/.test(String(refused.data.error)), `error text ${JSON.stringify(refused.data.error)}`);
        const r = await call('add_lower_third', {
          text: 'RLB smoke lower third',
          track_index: 1,
          style: 'Text+',
          x_pct: 8,
          y_pct: 15,
          opacity: 90,
          font: 'Arial',
          color: { r: 1, g: 1, b: 1 },
          size: 0.08,
          start_frame: 150024,
          duration_frames: 50,
          confirm: true,
        });
        expect(!r.isError, r.data.error ?? r.text);
        lowerThirdItemId = r.data.unique_id;
        st.lowerThirdMediaId = r.data.media_unique_id;
        return `placed unique_id ${r.data.unique_id} (reusable media pool item ${r.data.media_unique_id}), start ${r.data.start}, end ${r.data.end}`;
      });

      await check('the scratch timeline used to build the lower third is gone, and the compound clip is left in the Media Pool', async () => {
        const list = await call('list_timelines');
        expect(!list.isError, list.data.error ?? list.text);
        const leftover = (list.data.timelines ?? []).find((t) => String(t.name ?? '').startsWith('RLB_lt_scratch_'));
        expect(!leftover, `scratch timeline left behind: ${JSON.stringify(leftover)}`);
        const clips = await call('find_clip', { query: 'RLB Lower Third' });
        expect(!clips.isError, clips.data.error ?? clips.text);
        const found = (clips.data.clips ?? []).find((c) => c.unique_id === st.lowerThirdMediaId);
        expect(found, `compound clip ${st.lowerThirdMediaId} not found via find_clip (searched every bin recursively)`);
        return `scratch timeline cleaned up; compound clip ${st.lowerThirdMediaId} left in the Media Pool as a reusable asset`;
      });

      let endCardItemId;
      await check('add_end_card refuses without confirm, then builds a scratch-timeline compound clip and appends it after everything on V1', async () => {
        const refused = await call('add_end_card', { text: 'RLB smoke end card', track_index: 1, duration_frames: 60 });
        expect(refused.isError === true, `not refused: ${JSON.stringify(refused.data)}`);
        expect(/confirm=true/.test(String(refused.data.error)), `error text ${JSON.stringify(refused.data.error)}`);
        const r = await call('add_end_card', {
          text: 'RLB smoke end card',
          track_index: 1,
          duration_frames: 60,
          style: 'Text+',
          x_pct: 50,
          y_pct: 50,
          opacity: 100,
          font: 'Arial',
          color: { r: 1, g: 1, b: 1 },
          size: 0.08,
          confirm: true,
        });
        expect(!r.isError, r.data.error ?? r.text);
        endCardItemId = r.data.unique_id;
        st.endCardMediaId = r.data.media_unique_id;
        expect(r.data.duration === 60, `duration ${r.data.duration}`);
        return `placed unique_id ${r.data.unique_id} (reusable media pool item ${r.data.media_unique_id}), start ${r.data.start}, end ${r.data.end}`;
      });

      await check('the scratch timeline used to build the end card is gone, and the compound clip is left in the Media Pool', async () => {
        const list = await call('list_timelines');
        expect(!list.isError, list.data.error ?? list.text);
        const leftover = (list.data.timelines ?? []).find((t) => String(t.name ?? '').startsWith('RLB_ec_scratch_'));
        expect(!leftover, `scratch timeline left behind: ${JSON.stringify(leftover)}`);
        const clips = await call('find_clip', { query: 'RLB End Card' });
        expect(!clips.isError, clips.data.error ?? clips.text);
        const found = (clips.data.clips ?? []).find((c) => c.unique_id === st.endCardMediaId);
        expect(found, `compound clip ${st.endCardMediaId} not found via find_clip (searched every bin recursively)`);
        return `scratch timeline cleaned up; compound clip ${st.endCardMediaId} left in the Media Pool as a reusable asset`;
      });

      await check(`make_vertical_variant refuses without confirm, then duplicates ${SMOKE_TIMELINE} into a 1080x1920 variant and crops every video item`, async () => {
        const refused = await call('make_vertical_variant', { new_name: `${SMOKE_TIMELINE}-vertical` });
        expect(refused.isError === true, `not refused: ${JSON.stringify(refused.data)}`);
        expect(/confirm=true/.test(String(refused.data.error)), `error text ${JSON.stringify(refused.data.error)}`);
        const r = await call('make_vertical_variant', { new_name: `${SMOKE_TIMELINE}-vertical`, confirm: true });
        expect(!r.isError, r.data.error ?? r.text);
        st.verticalVariantId = r.data.unique_id;
        expect(r.data.source === SMOKE_TIMELINE, `source ${JSON.stringify(r.data.source)}`);
        expect(r.data.after?.timelineResolutionWidth === '1080' && r.data.after?.timelineResolutionHeight === '1920', `after ${JSON.stringify(r.data.after)}`);
        const items = r.data.items ?? [];
        // Scaling=Crop is measured (set_cinematic_crop) to refuse on a generator item such as
        // bridge-smoke's own Solid Color item from the earlier create_timeline measurement, so
        // items_failed is reported, not asserted empty.
        expect(items.length > 0, `no items reported: ${JSON.stringify(r.data)}`);
        return `vertical variant ${JSON.stringify(r.data.name)} (unique id ${r.data.unique_id}); items ${JSON.stringify(r.data.items?.map((it) => it.unique_id))}, items_failed ${JSON.stringify(r.data.items_failed)}`;
      });

      await check(`${SMOKE_TIMELINE} itself is untouched by make_vertical_variant (still the current timeline, same item count)`, async () => {
        const list = await call('list_timelines');
        expect(!list.isError, list.data.error ?? list.text);
        const current = (list.data.timelines ?? []).find((t) => t.unique_id === list.data.current_unique_id);
        expect(current?.name === SMOKE_TIMELINE, `current timeline is ${JSON.stringify(current?.name)}, expected ${SMOKE_TIMELINE}`);
        return `current timeline is still ${SMOKE_TIMELINE}`;
      });

      await check('delete_timeline_items refuses without confirm, then removes the trimmed item, the overlay, the title, the logo, the lower third and the end card from V1', async () => {
        const ids = [appendedItemId, overlayItemId, titleItemId, logoItemId, lowerThirdItemId, endCardItemId];
        const refused = await call('delete_timeline_items', { unique_ids: ids });
        expect(refused.isError === true, `not refused: ${JSON.stringify(refused.data)}`);
        expect(/confirm=true/.test(String(refused.data.error)), `error text ${JSON.stringify(refused.data.error)}`);
        const r = await call('delete_timeline_items', { unique_ids: ids, confirm: true });
        expect(!r.isError, r.data.error ?? r.text);
        expect(r.data.deleted_count === 6, `deleted_count ${r.data.deleted_count}`);
        return `removed ${JSON.stringify(r.data.deleted)}`;
      });
      await check('delete_timeline_items surfaces an unknown unique_id', async () => {
        const r = await call('delete_timeline_items', { unique_ids: ['RLB_no_such_item'], confirm: true });
        expect(r.isError === true, `not an error: ${JSON.stringify(r.data)}`);
        expect(/not found by unique_id/.test(String(r.data.error)), `error text ${JSON.stringify(r.data.error)}`);
      });
    } else if (binCreated) {
      line('SKIP', 'append_clips', `no content on ${SMOKE_TIMELINE}`);
      line('SKIP', 'trim_timeline_item', `no content on ${SMOKE_TIMELINE}`);
      line('SKIP', 'set_clip_properties', `no content on ${SMOKE_TIMELINE}`);
      line('SKIP', 'set_clip_color', `no content on ${SMOKE_TIMELINE}`);
      line('SKIP', 'set_clips_enabled', `no content on ${SMOKE_TIMELINE}`);
      line('SKIP', 'delete_timeline_items', `no content on ${SMOKE_TIMELINE}`);
    }

    if (st.importedClipId) {
      // add_intro_outro ripple-shifts the WHOLE current timeline for its intro half, so this runs
      // on its own throwaway timeline (never bridge-smoke) to keep every later check's frame
      // numbers meaningful; current timeline is switched back to bridge-smoke right afterward.
      await check(`create_timeline ${SMOKE_TIMELINE}-bookends for add_intro_outro (its own throwaway timeline, never bridge-smoke)`, async () => {
        const r = await call('create_timeline', { name: `${SMOKE_TIMELINE}-bookends`, confirm: true });
        expect(!r.isError, r.data.error ?? r.text);
        st.bookendsTimelineId = r.data.unique_id;
        return `unique id ${r.data.unique_id}, became_current ${r.data.became_current}`;
      });

      let sf, aStart, aEnd, bStart, bEnd;
      if (st.bookendsTimelineId) {
        await check('set up two icon.png clips with a gap on bookends V1, for add_intro_outro to shift', async () => {
          const r = await lua(`${LUA_PRELUDE}local tl = find_tl(${luaStr(st.bookendsTimelineId)})
if not tl then error("bookends timeline not found by unique id") end
local mp = project:GetMediaPool()
local function find_clip(folder, clip_id)
  local clips = folder:GetClipList() or {}
  for i = 1, #clips do
    if clips[i]:GetUniqueId() == clip_id then return clips[i] end
  end
  local subs = folder:GetSubFolderList() or {}
  for i = 1, #subs do
    local found = find_clip(subs[i], clip_id)
    if found then return found end
  end
  return nil
end
local icon = find_clip(mp:GetRootFolder(), ${luaStr(st.importedClipId)})
if not icon then error("imported icon.png not found by unique id") end
local sf = tl:GetStartFrame()
local function place_at(start, dur)
  local added = mp:AppendToTimeline({ { mediaPoolItem = icon, trackIndex = 1 } })
  local item = added[1]
  local s, e = sf + start, sf + start + dur
  if s >= item:GetEnd() then item:SetEnd(e); item:SetStart(s) else item:SetStart(s); item:SetEnd(e) end
  return item
end
local a = place_at(0, 100)
local b = place_at(150, 100)
return { sf = sf, a_start = a:GetStart(), a_end = a:GetEnd(), b_start = b:GetStart(), b_end = b:GetEnd() }`);
          sf = r.sf;
          aStart = r.a_start;
          aEnd = r.a_end;
          bStart = r.b_start;
          bEnd = r.b_end;
          return `clip a ${aStart}-${aEnd}, clip b ${bStart}-${bEnd}, gap ${aEnd}-${bStart}`;
        });

        await check('add_intro_outro refuses without confirm and without at least one of intro/outro', async () => {
          const neither = await call('add_intro_outro', { confirm: true });
          expect(neither.isError === true, `not refused: ${JSON.stringify(neither.data)}`);
          expect(/at least one of intro or outro/.test(String(neither.data.error)), `error text ${JSON.stringify(neither.data.error)}`);
          const refused = await call('add_intro_outro', { intro: { media_unique_id: st.importedClipId, track_index: 1 } });
          expect(refused.isError === true, `not refused: ${JSON.stringify(refused.data)}`);
          expect(/confirm=true/.test(String(refused.data.error)), `error text ${JSON.stringify(refused.data.error)}`);
        });

        let introResult, outroResult;
        await check('add_intro_outro inserts an intro (ripple-shifting both existing clips and the gap) and appends an outro', async () => {
          const r = await call('add_intro_outro', {
            intro: { media_unique_id: st.importedClipId, track_index: 1 },
            outro: { media_unique_id: st.importedClipId, track_index: 1 },
            confirm: true,
          });
          expect(!r.isError, r.data.error ?? r.text);
          introResult = r.data.intro;
          outroResult = r.data.outro;
          expect(introResult && introResult.start === sf, `intro did not land at the timeline's start frame ${sf}: ${JSON.stringify(introResult)}`);
          expect(introResult.end === sf + introResult.shifted_frames, `intro end does not match its own shifted_frames: ${JSON.stringify(introResult)}`);
          return `intro ${JSON.stringify(introResult)}, outro ${JSON.stringify(outroResult)}`;
        });

        await check('the ripple preserved the original gap between the two clips, now shifted by the intro duration, and the outro landed after everything', async () => {
          const r = await lua(`${LUA_PRELUDE}local tl = find_tl(${luaStr(st.bookendsTimelineId)})
if not tl then error("bookends timeline not found by unique id") end
local items = tl:GetItemListInTrack("video", 1) or {}
local out = {}
for i = 1, #items do out[i] = { name = items[i]:GetName(), start = items[i]:GetStart(), ["end"] = items[i]:GetEnd() } end
return { items = out }`);
          const shiftFrames = introResult.shifted_frames;
          const items = asList(r.items).sort((a, b) => a.start - b.start);
          expect(items.length === 4, `expected 4 items (intro, two shifted clips, outro), got ${items.length}: ${JSON.stringify(items)}`);
          expect(items[0].start === sf && items[0].end === sf + shiftFrames, `intro item ${JSON.stringify(items[0])}`);
          expect(items[1].start === aStart + shiftFrames && items[1].end === aEnd + shiftFrames, `first shifted clip ${JSON.stringify(items[1])}`);
          expect(items[2].start === bStart + shiftFrames && items[2].end === bEnd + shiftFrames, `second shifted clip did not preserve the gap: ${JSON.stringify(items[2])}`);
          expect(items[3].start === items[2].end, `outro did not land right after the last shifted clip: ${JSON.stringify(items[3])}`);
          expect(items[3].end === items[3].start + outroResult.duration, `outro end/duration mismatch: ${JSON.stringify(items[3])}`);
          return `4 items on V1, gap preserved at the shifted position, shifted by ${shiftFrames} frames, outro appended after everything`;
        });

        await check('set_current_timeline back to bridge-smoke before continuing', async () => {
          const r = await call('set_current_timeline', { name: SMOKE_TIMELINE });
          expect(!r.isError, r.data.error ?? r.text);
          return `${JSON.stringify(r.data.name)} (index ${r.data.index})`;
        });
      }
    } else {
      line('SKIP', 'add_intro_outro', 'icon.png was not imported');
    }

    if (st.importedClipId) {
      // apply_fusion_template needs a real .comp file to import. Rather than require a brand-kit
      // asset, this builds one with add_title itself (already proven) on its own throwaway
      // timeline, exports it with a raw ExportFusionComp call (not itself a wrapped tool), then
      // applies that export onto a different clip with the real apply_fusion_template tool.
      let targetItemId;
      let compDir;
      await check(`create_timeline ${SMOKE_TIMELINE}-fusiontpl for apply_fusion_template (its own throwaway timeline, never bridge-smoke)`, async () => {
        const r = await call('create_timeline', { name: `${SMOKE_TIMELINE}-fusiontpl`, confirm: true });
        expect(!r.isError, r.data.error ?? r.text);
        st.fusionTemplateTimelineId = r.data.unique_id;
        return `unique id ${r.data.unique_id}, became_current ${r.data.became_current}`;
      });

      if (st.fusionTemplateTimelineId) {
        await check('place icon.png on fusiontpl V1 as the target clip (append_clips)', async () => {
          const r = await call('append_clips', { clips: [{ unique_id: st.importedClipId }], track_index: 1 });
          expect(!r.isError, r.data.error ?? r.text);
          const items = asList(r.data.items);
          expect(items.length === 1, `expected 1 appended item, got ${items.length}`);
          targetItemId = await lua(`${LUA_PRELUDE}local tl = find_tl(${luaStr(st.fusionTemplateTimelineId)})
if not tl then error("fusiontpl timeline not found by unique id") end
local track_items = tl:GetItemListInTrack("video", 1) or {}
if #track_items ~= 1 then error("expected exactly 1 item on fusiontpl V1, found " .. #track_items) end
return track_items[1]:GetUniqueId()`);
          return `target unique_id ${targetItemId}, ${items[0].start}..${items[0].end}`;
        });

        let compPath;
        if (targetItemId) {
          await check('add_title builds a proven Fusion title well after the target clip (for exporting, not for the ripple)', async () => {
            const r = await call('add_title', { text: 'PROBE', timecode: '01:00:10:00', style: 'Text+', confirm: true });
            expect(!r.isError, r.data.error ?? r.text);
            compDir = mkdtempSync(join(tmpdir(), 'bridge-smoke-fusiontpl-'));
            compPath = join(compDir, 'title.comp');
            const exported = await lua(`${LUA_PRELUDE}local tl = find_tl(${luaStr(st.fusionTemplateTimelineId)})
if not tl then error("fusiontpl timeline not found by unique id") end
local function find_item(id)
  local items = tl:GetItemListInTrack("video", 1) or {}
  for i = 1, #items do if items[i]:GetUniqueId() == id then return items[i] end end
  return nil
end
local title_item = find_item(${luaStr(r.data.unique_id)})
if not title_item then error("title item not found by unique id") end
return title_item:ExportFusionComp(${luaStr(compPath)}, 1)`);
            expect(exported === true, `ExportFusionComp returned ${JSON.stringify(exported)}`);
            expect(existsSync(compPath), `no file at ${JSON.stringify(compPath)}`);
            return `exported title unique_id ${r.data.unique_id} to ${compPath}`;
          });

          if (compPath) {
            await check('apply_fusion_template refuses without confirm, then imports the exported .comp onto the target clip', async () => {
              const refused = await call('apply_fusion_template', { unique_id: targetItemId, comp_path: compPath });
              expect(refused.isError === true, `not refused: ${JSON.stringify(refused.data)}`);
              expect(/confirm=true/.test(String(refused.data.error)), `error text ${JSON.stringify(refused.data.error)}`);
              const r = await call('apply_fusion_template', { unique_id: targetItemId, comp_path: compPath, confirm: true });
              expect(!r.isError, r.data.error ?? r.text);
              expect(r.data.comp_count === 1, `comp_count ${JSON.stringify(r.data.comp_count)}`);
              expect(asList(r.data.comp_names).length === 1, `comp_names ${JSON.stringify(r.data.comp_names)}`);
              return `comp_count ${r.data.comp_count}, comp_names ${JSON.stringify(r.data.comp_names)}`;
            });

            await check('apply_fusion_template surfaces a missing unique_id and a bad comp_path as isError', async () => {
              const missing = await call('apply_fusion_template', { unique_id: 'no-such-id', comp_path: compPath, confirm: true });
              expect(missing.isError === true, `not refused: ${JSON.stringify(missing.data)}`);
              const badPath = await call('apply_fusion_template', { unique_id: targetItemId, comp_path: join(compDir, 'missing.comp'), confirm: true });
              expect(badPath.isError === true, `not refused: ${JSON.stringify(badPath.data)}`);
            });
          }
        }
        if (compDir) rmSync(compDir, { recursive: true, force: true });

        await check('set_current_timeline back to bridge-smoke before continuing', async () => {
          const r = await call('set_current_timeline', { name: SMOKE_TIMELINE });
          expect(!r.isError, r.data.error ?? r.text);
          return `${JSON.stringify(r.data.name)} (index ${r.data.index})`;
        });
      }
    } else {
      line('SKIP', 'apply_fusion_template', 'icon.png was not imported');
    }

    let markersAdded = 0;
    const addMarker = (frame, name) => call('add_marker', { frame, color: 'Blue', name, note: SMOKE_TIMELINE, duration: 1 });
    if (hasContent) {
      await check('add_marker frame 1 (relative to the timeline start, the measured case)', async () => {
        const r = await addMarker(1, 'smoke-1');
        expect(!r.isError, r.data.error ?? r.text);
        markersAdded += 1;
        expect(r.data.marker && r.data.marker.name === 'smoke-1', `marker not read back: ${JSON.stringify(r.data.marker)}`);
        return `on ${JSON.stringify(r.data.timeline)}: ${JSON.stringify(r.data.marker)}`;
      });
      await check('add_marker frame 0 (measurement)', async () => {
        const r = await addMarker(0, 'smoke-0');
        if (r.isError) return new Info(`frame 0 refused: ${r.data.error}`);
        markersAdded += 1;
        return new Info(`frame 0 accepted: ${JSON.stringify(r.data.marker)}`);
      });
      await check('add_marker frame 1 again (occupied frame, measurement)', async () => {
        const r = await addMarker(1, 'smoke-dup');
        if (r.isError) return new Info(`refused as the tool description says: ${r.data.error}`);
        markersAdded += 1;
        return new Info(`Resolve accepted a second marker at frame 1: ${JSON.stringify(r.data.marker)} (the add_marker description assumes a refusal)`);
      });
      await check('GetMarkers read-back (checked in Lua by key)', async () => {
        const r = await lua(`${LUA_PRELUDE}local tl = find_tl(${luaStr(st.smokeId)})
if not tl then error("bridge-smoke not found by unique id") end
local m = tl:GetMarkers() or {}
local count = 0
for _, v in pairs(m) do if type(v) == "table" then count = count + 1 end end
return { has0 = m[0] ~= nil, has1 = m[1] ~= nil, count = count, name1 = m[1] and m[1].name or nil, name0 = m[0] and m[0].name or nil }`);
        expect(r.has1 === true && r.name1 === 'smoke-1', `frame 1 marker missing: ${JSON.stringify(r)}`);
        expect(r.count === markersAdded, `GetMarkers has ${r.count} marker(s), ${markersAdded} were added`);
        return `count ${r.count}, frame 1 ${JSON.stringify(r.name1)}, frame 0 ${r.has0 ? JSON.stringify(r.name0) : 'absent'}`;
      });
      await check('add_markers_batch adds two new markers in one call', async () => {
        const r = await call('add_markers_batch', {
          markers: [
            { frame: 5, color: 'Blue', name: 'batch-5' },
            { frame: 6, color: 'Blue', name: 'batch-6' },
          ],
        });
        expect(!r.isError, r.data.error ?? r.text);
        expect(r.data.added_count === 2, `added_count ${r.data.added_count}, failed ${JSON.stringify(r.data.failed)}`);
        markersAdded += r.data.added_count;
        return `added ${JSON.stringify(r.data.added)}, requested ${r.data.requested}`;
      });
      await check('add_markers_batch on an already-occupied frame (measurement: a duplicate may be accepted or refused) plus one new frame', async () => {
        const r = await call('add_markers_batch', {
          markers: [
            { frame: 5, color: 'Blue', name: 'batch-dup' },
            { frame: 8, color: 'Blue', name: 'batch-8' },
          ],
        });
        expect(!r.isError, r.data.error ?? r.text);
        expect(r.data.added_count === 1 || r.data.added_count === 2, `added_count ${r.data.added_count}`);
        markersAdded += r.data.added_count;
        return `added ${JSON.stringify(r.data.added)} (${r.data.added_count}/2), failed ${JSON.stringify(r.data.failed)}`;
      });
    } else {
      line('SKIP', 'add_marker / GetMarkers', `no content on ${SMOKE_TIMELINE}`);
      line('SKIP', 'add_markers_batch', `no content on ${SMOKE_TIMELINE}`);
    }

    await check('get_timeline_items pagination (video track 1, limit 1)', async () => {
      const r = await call('get_timeline_items', { track_type: 'video', track_index: 1, offset: 0, limit: 1 });
      expect(!r.isError, r.data.error ?? r.text);
      const items = asList(r.data.items);
      expect(typeof r.data.total === 'number' && r.data.offset === 0 && r.data.limit === 1, `shape ${JSON.stringify({ total: r.data.total, offset: r.data.offset, limit: r.data.limit })}`);
      expect(items.length === Math.min(1, r.data.total), `${items.length} item(s) returned for total ${r.data.total}`);
      expect(r.data.truncated === items.length < r.data.total, `truncated ${r.data.truncated} with ${items.length} of ${r.data.total}`);
      const first = items[0];
      return `total ${r.data.total}, returned ${items.length}, truncated ${r.data.truncated}, track ${JSON.stringify(r.data.track_name)} of ${r.data.track_count}${first ? `; first ${JSON.stringify(first.name)} ${first.type} ${first.start}..${first.end}` : ''}`;
    });

    await check('list_media_pool_clips pagination (root bin, limit 1)', async () => {
      const r = await call('list_media_pool_clips', { bin_path: '/', offset: 0, limit: 1 });
      expect(!r.isError, r.data.error ?? r.text);
      const clips = asList(r.data.clips);
      expect(typeof r.data.total === 'number' && r.data.offset === 0 && r.data.limit === 1, `shape ${JSON.stringify({ total: r.data.total, offset: r.data.offset, limit: r.data.limit })}`);
      expect(clips.length === Math.min(1, r.data.total), `${clips.length} clip(s) returned for total ${r.data.total}`);
      expect(r.data.truncated === clips.length < r.data.total, `truncated ${r.data.truncated} with ${clips.length} of ${r.data.total}`);
      const first = clips[0];
      return `total ${r.data.total}, returned ${clips.length}, truncated ${r.data.truncated}${first ? `; first ${JSON.stringify(first.name)} ${first.type} ${first.resolution} ${first.fps} fps` : ''}`;
    });

    await check('run_lua truncated result (a 200 KB string, above the 192 KB ceiling)', async () => {
      const r = await call('run_lua', { code: 'return string.rep("x", 200 * 1024)', timeout_s: toolTimeoutS }, toolTimeoutS);
      expect(!r.isError, r.data.error ?? r.text);
      expect(r.data.truncated === true && r.data.result === null, `truncated ${r.data.truncated}, result ${typeof r.data.result}`);
      expect(typeof r.data.result_bytes === 'number' && r.data.result_bytes > 192 * 1024, `result_bytes ${r.data.result_bytes}`);
      expect(typeof r.data.result_preview === 'string' && r.data.result_preview.length > 0, 'no result_preview');
      return `result_bytes ${r.data.result_bytes}, preview ${r.data.result_preview.length} chars, bridge ${r.data.ms} ms`;
    });

    if (hasContent) {
      await check('delete_markers refuses without confirm', async () => {
        const r = await call('delete_markers', { color: 'Blue', confirm: false });
        expect(r.isError === true, `not refused: ${JSON.stringify(r.data)}`);
        expect(/confirm/i.test(String(r.data.error)), `error text ${JSON.stringify(r.data.error)}`);
        return String(r.data.error);
      });
      await check('delete_markers Blue with confirm=true', async () => {
        const r = await call('delete_markers', { color: 'Blue', confirm: true });
        expect(!r.isError, r.data.error ?? r.text);
        expect(r.data.deleted === markersAdded && r.data.remaining === 0, `deleted ${r.data.deleted} (added ${markersAdded}), remaining ${r.data.remaining}`);
        return `deleted ${r.data.deleted}, remaining ${r.data.remaining}`;
      });
    }

    if (!hasContent) {
      line('SKIP', 'render_current_timeline', `no content on ${SMOKE_TIMELINE}; deliver page required: not measured`);
    } else if (noRender) {
      line('SKIP', 'render_current_timeline', '--no-render; deliver page required: not measured');
    } else {
      await check('render_current_timeline + get_render_status (Deliver-page measurement)', async () => {
        st.renderDir = mkdtempSync(join(tmpdir(), 'bridge-smoke-'));
        const start = () => call('render_current_timeline', { output_dir: st.renderDir, filename: SMOKE_TIMELINE }, 75);
        const pageBefore = await lua('return resolve:GetCurrentPage()');
        let r = await start();
        let deliverRequired = 'no';
        let firstError;
        if (r.isError) {
          firstError = r.data.error ?? r.text;
          const sw = await lua('return resolve:OpenPage("deliver")');
          expect(sw === true, `OpenPage("deliver") returned ${JSON.stringify(sw)} after the first attempt failed on page ${pageBefore}: ${firstError}`);
          r = await start();
          expect(!r.isError, `failed on page ${pageBefore} (${firstError}) and on the deliver page (${r.data.error ?? r.text})`);
          deliverRequired = 'yes';
        }
        expect(typeof r.data.job_id === 'string' && r.data.job_id.length > 0, `no job id: ${JSON.stringify(r.data)}`);
        st.jobId = r.data.job_id;
        const job = r.data.job && typeof r.data.job === 'object' ? r.data.job : null;
        const t0 = Date.now();
        let last = {};
        let polls = 0;
        for (;;) {
          const s = await call('get_render_status', { job_id: st.jobId }, 45);
          expect(!s.isError, s.data.error ?? s.text);
          polls += 1;
          last = s.data.status && typeof s.data.status === 'object' ? s.data.status : {};
          const js = String(last.JobStatus ?? '');
          if (!(js.startsWith('Ready') || js === 'Rendering')) break;
          if (Date.now() - t0 >= RENDER_DEADLINE_MS) {
            await lua(`${LUA_PRELUDE}project:StopRendering() return true`);
            throw new Error(`still ${js} (${last.CompletionPercentage}%) after ${RENDER_DEADLINE_MS / 1000} s; StopRendering called`);
          }
          await sleep(1000);
        }
        const js = String(last.JobStatus ?? '');
        expect(js === 'Complete', `job ended ${JSON.stringify(js)}${last.Error ? `: ${last.Error}` : ''}`);
        const files = readdirSync(st.renderDir);
        expect(files.length > 0, `no file rendered into ${st.renderDir}`);
        const outFile = job && typeof job.TargetDir === 'string' && typeof job.OutputFilename === 'string' ? join(job.TargetDir, job.OutputFilename) : undefined;
        const pageAfter = await lua('return resolve:GetCurrentPage()');
        return `deliver page required: ${deliverRequired} (started from page ${pageBefore}${firstError ? `; first attempt: ${firstError}` : ''}); job ${st.jobId} Complete after ${polls} poll(s), ${last.TimeTakenToRenderInMs ?? '?'} ms, format ${JSON.stringify(r.data.format_codec ?? null)}; output ${files.join(', ')}${outFile ? ` (job.OutputFilename ${existsSync(outFile) ? 'exists' : 'missing'})` : ''}; page after ${pageAfter}`;
      });
    }

    if (st.prevTimelineName) {
      await check('set_current_timeline back to the previous timeline', async () => {
        const r = await call('set_current_timeline', { name: st.prevTimelineName });
        expect(!r.isError, r.data.error ?? r.text);
        expect(r.data.unique_id === st.prevTimelineId, `unique id ${r.data.unique_id} differs from ${st.prevTimelineId} (a duplicate name?)`);
        return `${JSON.stringify(r.data.name)} (index ${r.data.index})`;
      });
    }
  } finally {
    if (!(await cleanup())) code = 1;
  }

  await check(`list_timelines no longer lists ${SMOKE_TIMELINE}`, async () => {
    const r = await call('list_timelines');
    expect(!r.isError, r.data.error ?? r.text);
    const tls = asList(r.data.timelines);
    expect(!tls.some((t) => t && t.name === SMOKE_TIMELINE), `${SMOKE_TIMELINE} is still listed`);
    expect(tls.length === info.timeline_count, `${tls.length} timeline(s), ${info.timeline_count} before the run`);
    const cur = tls.find((t) => t && t.is_current === true);
    if (st.prevTimelineId) expect(cur && cur.unique_id === st.prevTimelineId, `current timeline is ${JSON.stringify(cur?.name)}, expected ${JSON.stringify(st.prevTimelineName)}`);
    return `${tls.length} timeline(s), current ${cur ? JSON.stringify(cur.name) : 'none'}`;
  });
  console.log(`note: project ${JSON.stringify(st.projectName)} was modified (a timeline created and deleted${st.jobId ? ', render TargetDir/CustomName set' : ''}); Resolve's live save persists this.`);
  return code;
}

/** Deletes bridge-smoke by unique id, restores the previous timeline and page, removes the temp dir. */
async function cleanup() {
  if (!st.smokeId) {
    if (st.renderDir) rmSync(st.renderDir, { recursive: true, force: true });
    return true;
  }
  return check(`cleanup: delete ${SMOKE_TIMELINE}, restore the timeline and page`, async () => {
    let r;
    try {
      r = await lua(`${LUA_PRELUDE}local id = ${luaStr(st.smokeId)}
local r = {}
if project:IsRenderingInProgress() then project:StopRendering(); r.stopped_render = true end
${st.jobId ? `r.job_deleted = project:DeleteRenderJob(${luaStr(st.jobId)})` : ''}
${st.prevTimelineId ? `local prev = find_tl(${luaStr(st.prevTimelineId)})
if prev then r.restored_timeline = project:SetCurrentTimeline(prev) else r.restored_timeline = "previous timeline not found" end` : ''}
${st.duplicateId ? `local dup = find_tl(${luaStr(st.duplicateId)})
if dup then r.duplicate_deleted = project:GetMediaPool():DeleteTimelines({ dup }) else r.duplicate_deleted = "absent" end` : ''}
${st.createId ? `local created2 = find_tl(${luaStr(st.createId)})
if created2 then r.created_deleted = project:GetMediaPool():DeleteTimelines({ created2 }) else r.created_deleted = "absent" end` : ''}
${st.bookendsTimelineId ? `local bookends = find_tl(${luaStr(st.bookendsTimelineId)})
if bookends then r.bookends_deleted = project:GetMediaPool():DeleteTimelines({ bookends }) else r.bookends_deleted = "absent" end` : ''}
${st.fusionTemplateTimelineId ? `local fusiontpl = find_tl(${luaStr(st.fusionTemplateTimelineId)})
if fusiontpl then r.fusiontpl_deleted = project:GetMediaPool():DeleteTimelines({ fusiontpl }) else r.fusiontpl_deleted = "absent" end` : ''}
${st.verticalVariantId ? `local vertical = find_tl(${luaStr(st.verticalVariantId)})
if vertical then r.vertical_deleted = project:GetMediaPool():DeleteTimelines({ vertical }) else r.vertical_deleted = "absent" end` : ''}
local smoke = find_tl(id)
if smoke then r.deleted_timeline = project:GetMediaPool():DeleteTimelines({ smoke }) else r.deleted_timeline = "absent" end
${st.importedClipId ? `local function find_clip(folder, clip_id)
  local clips = folder:GetClipList() or {}
  for i = 1, #clips do
    if clips[i]:GetUniqueId() == clip_id then return clips[i] end
  end
  local subs = folder:GetSubFolderList() or {}
  for i = 1, #subs do
    local found = find_clip(subs[i], clip_id)
    if found then return found end
  end
  return nil
end
local clip = find_clip(project:GetMediaPool():GetRootFolder(), ${luaStr(st.importedClipId)})
if clip then r.clip_deleted = project:GetMediaPool():DeleteClips({ clip }) else r.clip_deleted = "absent" end` : ''}
${st.lowerThirdMediaId ? `local function find_clip2(folder, clip_id)
  local clips = folder:GetClipList() or {}
  for i = 1, #clips do
    if clips[i]:GetUniqueId() == clip_id then return clips[i] end
  end
  local subs = folder:GetSubFolderList() or {}
  for i = 1, #subs do
    local found = find_clip2(subs[i], clip_id)
    if found then return found end
  end
  return nil
end
local lt_clip = find_clip2(project:GetMediaPool():GetRootFolder(), ${luaStr(st.lowerThirdMediaId)})
if lt_clip then r.lt_clip_deleted = project:GetMediaPool():DeleteClips({ lt_clip }) else r.lt_clip_deleted = "absent" end` : ''}
${st.endCardMediaId ? `local function find_clip3(folder, clip_id)
  local clips = folder:GetClipList() or {}
  for i = 1, #clips do
    if clips[i]:GetUniqueId() == clip_id then return clips[i] end
  end
  local subs = folder:GetSubFolderList() or {}
  for i = 1, #subs do
    local found = find_clip3(subs[i], clip_id)
    if found then return found end
  end
  return nil
end
local ec_clip = find_clip3(project:GetMediaPool():GetRootFolder(), ${luaStr(st.endCardMediaId)})
if ec_clip then r.ec_clip_deleted = project:GetMediaPool():DeleteClips({ ec_clip }) else r.ec_clip_deleted = "absent" end` : ''}
${st.binId ? `local bin_subs = project:GetMediaPool():GetRootFolder():GetSubFolderList() or {}
local bin
for i = 1, #bin_subs do if bin_subs[i]:GetUniqueId() == ${luaStr(st.binId)} then bin = bin_subs[i] end end
if bin then r.bin_deleted = project:GetMediaPool():DeleteFolders({ bin }) else r.bin_deleted = "absent" end` : ''}
${st.prevPage ? `if resolve:GetCurrentPage() ~= ${luaStr(st.prevPage)} then r.page_restored = resolve:OpenPage(${luaStr(st.prevPage)}) end` : ''}
r.page = resolve:GetCurrentPage()
r.timeline_count = project:GetTimelineCount()
r.smoke_present = find_tl(id) ~= nil
return r`);
    } catch (err) {
      throw new Error(`${err instanceof Error ? err.message : String(err)}. ${manualCleanup()}`);
    }
    expect(r.deleted_timeline === true || r.deleted_timeline === 'absent', `DeleteTimelines returned ${JSON.stringify(r.deleted_timeline)}. ${manualCleanup()}`);
    expect(r.smoke_present === false, `${SMOKE_TIMELINE} is still present. ${manualCleanup()}`);
    if (st.duplicateId) expect(r.duplicate_deleted === true || r.duplicate_deleted === 'absent', `duplicate DeleteTimelines returned ${JSON.stringify(r.duplicate_deleted)}. ${manualCleanup()}`);
    if (st.createId) expect(r.created_deleted === true || r.created_deleted === 'absent', `create_timeline DeleteTimelines returned ${JSON.stringify(r.created_deleted)}. ${manualCleanup()}`);
    if (st.bookendsTimelineId) expect(r.bookends_deleted === true || r.bookends_deleted === 'absent', `bookends timeline DeleteTimelines returned ${JSON.stringify(r.bookends_deleted)}. ${manualCleanup()}`);
    if (st.fusionTemplateTimelineId) expect(r.fusiontpl_deleted === true || r.fusiontpl_deleted === 'absent', `fusiontpl timeline DeleteTimelines returned ${JSON.stringify(r.fusiontpl_deleted)}. ${manualCleanup()}`);
    if (st.verticalVariantId) expect(r.vertical_deleted === true || r.vertical_deleted === 'absent', `vertical variant timeline DeleteTimelines returned ${JSON.stringify(r.vertical_deleted)}. ${manualCleanup()}`);
    if (st.importedClipId) expect(r.clip_deleted === true || r.clip_deleted === 'absent', `imported clip DeleteClips returned ${JSON.stringify(r.clip_deleted)}. ${manualCleanup()}`);
    if (st.lowerThirdMediaId) expect(r.lt_clip_deleted === true || r.lt_clip_deleted === 'absent', `lower third compound clip DeleteClips returned ${JSON.stringify(r.lt_clip_deleted)}. ${manualCleanup()}`);
    if (st.endCardMediaId) expect(r.ec_clip_deleted === true || r.ec_clip_deleted === 'absent', `end card compound clip DeleteClips returned ${JSON.stringify(r.ec_clip_deleted)}. ${manualCleanup()}`);
    if (st.binId) expect(r.bin_deleted === true || r.bin_deleted === 'absent', `RLB_smoke_bin DeleteFolders returned ${JSON.stringify(r.bin_deleted)}. ${manualCleanup()}`);
    if (st.jobId) expect(r.job_deleted === true, `DeleteRenderJob returned ${JSON.stringify(r.job_deleted)}; remove job ${st.jobId} from the render queue by hand`);
    if (st.prevTimelineId) expect(r.restored_timeline === true, `restoring the previous timeline: ${JSON.stringify(r.restored_timeline)}`);
    if (st.prevPage) expect(r.page === st.prevPage, `page is ${r.page}, expected ${st.prevPage}`);
    if (st.renderDir) rmSync(st.renderDir, { recursive: true, force: true });
    return `timeline(s) deleted${st.duplicateId ? ' (incl. duplicate)' : ''}${st.createId ? ' (incl. create_timeline)' : ''}${st.bookendsTimelineId ? ' (incl. bookends)' : ''}${st.fusionTemplateTimelineId ? ' (incl. fusiontpl)' : ''}${st.verticalVariantId ? ' (incl. vertical variant)' : ''}${st.importedClipId ? ', imported clip deleted' : ''}${st.lowerThirdMediaId ? ', lower third compound clip deleted' : ''}${st.endCardMediaId ? ', end card compound clip deleted' : ''}${st.binId ? ', bin deleted' : ''}${r.stopped_render ? ' (render stopped first)' : ''}, ${r.timeline_count} timeline(s) left, page ${r.page}${st.jobId ? ', render job deleted' : ''}${st.renderDir ? ', temp dir removed' : ''}`;
  });
}

async function stopBridge() {
  const r = await call('stop_bridge', {}, 10);
  if (r.isError) {
    console.log(`stop: ${r.data.error ?? r.text}`);
    return 1;
  }
  console.log(`stop: bridge "${r.data.bridge ?? '?'}" session ${r.data.session ?? '?'} stopped; relaunch it from Workspace > Scripts when needed`);
  return 0;
}

async function finish(code) {
  currentStep = 'closing the server';
  try {
    await client?.close();
  } catch (err) {
    line('FAIL', 'client.close', err instanceof Error ? err.message : String(err));
  }
  await check('lock and next.otio released after close', async () => {
    const lock = join(st.stateDir, 'lock');
    const req = join(st.stateDir, 'next.otio');
    const t0 = Date.now();
    while (Date.now() - t0 < 6000 && (existsSync(lock) || existsSync(req))) await sleep(100);
    expect(!existsSync(lock), `${lock} still exists`);
    expect(!existsSync(req), `${req} still exists`);
    return `${st.stateDir} clean`;
  });
  const failed = counts.FAIL > 0 || code !== 0;
  console.log(`SMOKE_RESULT: ${failed ? 'FAIL' : 'PASS'} (${counts.PASS} passed, ${counts.FAIL} failed, ${counts.SKIP} skipped, ${counts.INFO} measured)`);
  process.exit(failed ? 1 : 0);
}

setTimeout(() => {
  console.log(`SMOKE_RESULT: FAIL (watchdog: still in "${currentStep}" after ${WATCHDOG_MS / 60000} min; a modal dialog in Resolve wedges the bridge until it is answered). ${manualCleanup()}`);
  process.exit(1);
}, WATCHDOG_MS).unref();

process.on('SIGINT', () => {
  console.log(`\nSMOKE_RESULT: FAIL (interrupted during "${currentStep}"). ${manualCleanup()}`);
  process.exit(130);
});

let exitCode = 1;
try {
  await connect();
  exitCode = stopOnly ? await stopBridge() : await smoke();
} catch (err) {
  line('FAIL', currentStep, err instanceof Error ? err.message : String(err));
}
await finish(exitCode);
