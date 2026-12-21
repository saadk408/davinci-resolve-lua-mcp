// The 49 tools through an in-memory MCP client: metadata, result shapes, error mapping and the
// Lua each tool sends (captured by a recording Bridge stub), plus a few end-to-end cases through
// the real BridgeClient and the fake bridge.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import type { InstallResult } from '../src/bridgeInstall.js';
import { BridgeClient, START_INSTRUCTION } from '../src/protocol.js';
import { TOOL_NAMES } from '../src/server.js';
import { luaString } from '../src/lua.js';
import { BRIDGE_TAG, startFakeBridge } from './helpers/fakeBridge.js';
import { makeTempDirs } from './helpers/tmp.js';
import { BridgeError, rig, StubBridge, structured, text } from './helpers/rig.js';

test('tools/list: exactly the 49 tools, each with title, hints and openWorldHint false; instructions present', async () => {
  const r = await rig();
  try {
    const { tools } = await r.client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), [...TOOL_NAMES].sort());
    for (const t of tools) {
      assert.ok(t.title, `${t.name} has a title`);
      assert.ok((t.description ?? '').length > 60, `${t.name} has a description`);
      assert.ok(t.name.length <= 64);
      const a = t.annotations ?? {};
      assert.equal(a.openWorldHint, false, `${t.name} openWorldHint`);
      assert.equal(typeof a.readOnlyHint, 'boolean', `${t.name} readOnlyHint`);
      assert.equal(typeof a.destructiveHint, 'boolean', `${t.name} destructiveHint`);
      assert.ok(t.outputSchema, `${t.name} has an outputSchema`);
      assert.ok(!/always|you must|never call/i.test(t.description ?? ''), `${t.name} description describes, it does not instruct`);
    }
    const byName = Object.fromEntries(tools.map((t) => [t.name, t.annotations ?? {}]));
    for (const n of ['resolve_status', 'get_project_info', 'list_projects', 'list_timelines', 'list_media_pool_clips', 'get_timeline_items', 'get_render_status', 'scripting_api_docs', 'get_timeline_settings', 'undo_hint', 'find_clip', 'list_luts']) {
      assert.equal(byName[n]?.readOnlyHint, true, `${n} read-only`);
      assert.equal(byName[n]?.destructiveHint, false);
    }
    for (const n of ['run_lua', 'delete_markers', 'delete_timeline_items', 'trim_timeline_item', 'reset_grades']) assert.equal(byName[n]?.destructiveHint, true, `${n} destructive`);
    for (const n of [
      'add_marker',
      'set_current_timeline',
      'open_project',
      'render_current_timeline',
      'stop_bridge',
      'backup_project',
      'duplicate_timeline',
      'create_timeline',
      'capture_frame',
      'create_bin',
      'import_media',
      'append_clips',
      'set_clip_properties',
      'set_clip_color',
      'set_clips_enabled',
      'add_markers_batch',
      'set_timeline_format',
      'import_timeline_file',
      'add_overlay',
      'set_cinematic_crop',
      'apply_lut',
      'apply_cdl',
      'apply_look',
      'copy_grade',
      'manage_grade_versions',
      'make_vertical_variant',
    ]) {
      assert.equal(byName[n]?.readOnlyHint, false, `${n} write`);
      assert.equal(byName[n]?.destructiveHint, false, `${n} not destructive`);
    }
    const instructions = r.client.getInstructions() ?? '';
    assert.match(instructions, /Workspace > Scripts > resolve_mcp_bridge/);
    assert.match(instructions, /scripting_api_docs/);
    assert.match(instructions, /confirm=true/);
    assert.match(instructions, /get_render_status/);
    assert.equal(r.client.getServerVersion()?.name, 'davinci-resolve-lua-mcp');
  } finally {
    await r.close();
  }
});

test('resolve_status without a bridge is a normal result that says never started and how to start', async () => {
  const r = await rig();
  try {
    const res = await r.client.callTool({ name: 'resolve_status', arguments: {} });
    assert.notEqual(res.isError, true);
    const s = structured(res);
    assert.equal(s['alive'], false);
    assert.equal(s['reason'], 'never_started');
    assert.equal(s['start_instruction'], START_INSTRUCTION);
    assert.deepEqual(s['config_problems'], []);
    assert.equal(s['platform'], process.platform);
    assert.equal(s['state_dir_ascii'], true);
    assert.equal((s['bridge_script'] as InstallResult).outcome, 'up_to_date');
    assert.equal((s['server'] as { name: string }).name, 'davinci-resolve-lua-mcp');
    assert.ok(text(res).includes('"alive": false'));
    assert.equal(r.bridge.calls.length, 0, 'no run when not alive');
  } finally {
    await r.close();
  }
});

test('resolve_status when alive adds product, edition, page and project from one run', async () => {
  const stub = new StubBridge();
  stub.statusResult = { alive: true, lock: { path: '/x/lock', owned: true }, state_dir: '/x', ping: { product: 'DaVinci Resolve' }, ping_ms: 40 };
  stub.reply({ result: { ok: true, product: 'DaVinci Resolve', version: '21.1.0.17', is_studio: false, current_page: 'edit', project: 'Demo' } });
  const r = await rig(stub);
  try {
    const s = structured(await r.client.callTool({ name: 'resolve_status', arguments: {} }));
    assert.equal(s['alive'], true);
    assert.equal(s['is_studio'], false);
    assert.equal(s['current_page'], 'edit');
    assert.equal(s['project'], 'Demo');
    assert.equal(s['start_instruction'], undefined);
    assert.equal(stub.calls[0]?.op, 'run');
    assert.match(stub.lastCode(), /IsStudio\(\)/);
  } finally {
    await r.close();
  }
});

test('run_lua: success, chunk failure, table error, truncation and bridge errors', async () => {
  const stub = new StubBridge().reply(
    { result: { a: [1, 2] }, prints: ['hi\t1'], ms: 4, extra_returns: 1 },
    { ok: false, error: 'request:1: attempt to index a nil value', prints: ['before'], ms: 1 },
    { ok: false, error: { code: 7 }, prints: [], ms: 1 },
    { result: '{"a":"zzzz', truncated: true, result_bytes: 200_000, prints: [], prints_dropped: 3, ms: 9 },
    new BridgeError('timeout', 'the bridge did not answer request abc within 3.0 s', 'wait, then retry', { id: 'abc' }),
  );
  const r = await rig(stub);
  try {
    const okRes = await r.client.callTool({ name: 'run_lua', arguments: { code: 'return {a={1,2}}', timeout_s: 3 } });
    assert.notEqual(okRes.isError, true);
    const s1 = structured(okRes);
    assert.deepEqual(s1['result'], { a: [1, 2] });
    assert.deepEqual(s1['prints'], ['hi\t1']);
    assert.equal(s1['extra_returns'], 1);
    assert.equal(s1['truncated'], false);
    assert.equal(stub.calls[0]?.opts.timeoutMs, 3000);
    assert.equal(stub.calls[0]?.opts.code, 'return {a={1,2}}');

    const fail = await r.client.callTool({ name: 'run_lua', arguments: { code: 'x.y' } });
    assert.equal(fail.isError, true);
    assert.match(text(fail), /Lua error inside Resolve: request:1: attempt to index a nil value/);
    const s2 = structured(fail);
    assert.equal(s2['ok'], false);
    assert.deepEqual(s2['prints'], ['before']);
    assert.equal(stub.calls[1]?.opts.timeoutMs, 30_000, 'default timeout from config');

    const table = await r.client.callTool({ name: 'run_lua', arguments: { code: 'error({code=7})' } });
    assert.equal(table.isError, true);
    assert.match(text(table), /\{"code":7\}/);

    const big = await r.client.callTool({ name: 'run_lua', arguments: { code: 'big' } });
    assert.notEqual(big.isError, true);
    const s4 = structured(big);
    assert.equal(s4['truncated'], true);
    assert.equal(s4['result'], null);
    assert.equal(s4['result_preview'], '{"a":"zzzz');
    assert.equal(s4['result_bytes'], 200_000);
    assert.equal(s4['prints_dropped'], 3);
    assert.match(text(big), /result JSON is 200000 bytes, the cap is 64 KB/);

    const timeout = await r.client.callTool({ name: 'run_lua', arguments: { code: 'slow' } });
    assert.equal(timeout.isError, true);
    assert.match(text(timeout), /did not answer request abc.*wait, then retry/);
    assert.equal(structured(timeout)['kind'], 'timeout');

    const invalid = await r.client.callTool({ name: 'run_lua', arguments: { code: 'x', timeout_s: 999 } });
    assert.equal(invalid.isError, true, 'schema bounds are enforced');
  } finally {
    await r.close();
  }
});

test('read-only tools shape their results and map Lua-side failures to isError', async () => {
  const stub = new StubBridge().reply(
    { result: { ok: true, name: 'Demo', unique_id: 'u1', timeline_count: 2, database: { DbType: 'Disk', DbName: 'Local Database' }, frame_rate: 23.976 } },
    { result: { ok: true, folder: 'root', current: 'Demo', projects: {} } },
    { result: { ok: true, current_unique_id: 't1', timeline_count: 0, timelines: {} } },
    { result: { ok: true, bin_path: '/Footage', bin_unique_id: 'b1', total: 1, offset: 0, limit: 50, truncated: false, clips: [{ name: 'A001', fps: 25 }] } },
    { result: { ok: false, error: 'bin not found: /Nope', resolved_path: '/', available_bins: ['Footage'] } },
    { result: { ok: true, timeline: 'TL', track_type: 'video', track_index: 1, track_count: 2, total: 0, offset: 0, limit: 100, truncated: false, items: {} } },
    { result: { ok: true, job_id: 'j1', status: { JobStatus: 'Rendering', CompletionPercentage: 40 }, rendering_in_progress: true } },
    { result: { ok: false, error: 'no project is open in Resolve: open one in Resolve or call open_project' } },
  );
  const r = await rig(stub);
  try {
    const info = structured(await r.client.callTool({ name: 'get_project_info', arguments: {} }));
    assert.equal(info['name'], 'Demo');
    assert.equal(info['ok'], undefined, 'the Lua ok flag is stripped');
    assert.match(stub.lastCode(), /GetSettings\(\)/);
    assert.match(stub.lastCode(), /GetCurrentDatabase\(\)/);

    const projects = structured(await r.client.callTool({ name: 'list_projects', arguments: {} }));
    assert.deepEqual(projects['projects'], [], 'an empty Lua table becomes []');
    assert.match(stub.lastCode(), /GetProjectAttributesInCurrentFolder\(\)/);

    const timelines = structured(await r.client.callTool({ name: 'list_timelines', arguments: {} }));
    assert.deepEqual(timelines['timelines'], []);
    assert.match(stub.lastCode(), /GetTimelineByIndex\(i\)/);
    assert.match(stub.lastCode(), /GetTrackCount\("subtitle"\)/);

    const clips = structured(await r.client.callTool({ name: 'list_media_pool_clips', arguments: { bin_path: '/Footage/Day "1"' } }));
    assert.equal(clips['total'], 1);
    assert.match(stub.lastCode(), /local segments = \{ "Footage", "Day \\"1\\"" \}/);
    assert.match(stub.lastCode(), /local offset, limit = 0, 50/);
    assert.match(stub.lastCode(), /GetClipProperty\(\)/);

    const missing = await r.client.callTool({ name: 'list_media_pool_clips', arguments: { bin_path: 'Nope' } });
    assert.equal(missing.isError, true);
    assert.match(text(missing), /bin not found/);
    assert.deepEqual(structured(missing)['available_bins'], ['Footage']);

    const items = structured(await r.client.callTool({ name: 'get_timeline_items', arguments: { track_type: 'video', track_index: 1, offset: 0, limit: 100 } }));
    assert.deepEqual(items['items'], []);
    assert.match(stub.lastCode(), /GetItemListInTrack\(track_type, index\)/);
    assert.match(stub.lastCode(), /local track_type, index = "video", 1/);

    const status = structured(await r.client.callTool({ name: 'get_render_status', arguments: { job_id: 'j1' } }));
    assert.equal((status['status'] as { JobStatus: string }).JobStatus, 'Rendering');
    assert.match(stub.lastCode(), /GetRenderJobStatus\(job_id\)/);

    const noProject = await r.client.callTool({ name: 'list_timelines', arguments: {} });
    assert.equal(noProject.isError, true);
    assert.match(text(noProject), /no project is open/);

    const badPath = await r.client.callTool({ name: 'list_media_pool_clips', arguments: { bin_path: '/a//b' } });
    assert.equal(badPath.isError, true);
    assert.match(text(badPath), /empty segment/);
    assert.equal(stub.calls.length, 8, 'the bad path never reached the bridge');
  } finally {
    await r.close();
  }
});

test('write tools: markers, timeline switch, project switch and stop', async () => {
  const stub = new StubBridge().reply(
    { result: { ok: true, timeline: 'TL', timeline_unique_id: 't1', frame: 10, marker: { color: 'Blue', name: 'n', note: '', duration: 1, customData: '' } } },
    { result: { ok: false, error: 'AddMarker returned false: the frame is occupied by another marker or lies outside the timeline (frames are relative to the timeline start)', frame: 10 } },
    { result: { ok: true, timeline: 'TL', color: 'All', deleted: 2, remaining: 0 } },
    { result: { ok: false, error: 'unknown timeline: Nope', known_timelines: ['TL'] } },
    { result: { ok: true, name: 'TL', unique_id: 't1', index: 1 } },
    { result: { ok: true, name: 'Other', unique_id: 'p2', previous: 'Demo', saved_previous: true, already_open: false } },
    { op: 'stop', result: { ok: true, session: 'sess' } },
  );
  const r = await rig(stub);
  try {
    const added = structured(await r.client.callTool({ name: 'add_marker', arguments: { frame: 10, color: 'Blue', name: 'n "q"', note: 'line\nbreak' } }));
    assert.equal(added['frame'], 10);
    assert.equal((added['marker'] as { color: string }).color, 'Blue');
    assert.match(stub.lastCode(), /AddMarker\(frame, "Blue", "n \\"q\\"", "line\\nbreak", 1\)/);

    const occupied = await r.client.callTool({ name: 'add_marker', arguments: { frame: 10, color: 'Blue', name: 'n' } });
    assert.equal(occupied.isError, true);
    assert.match(text(occupied), /AddMarker returned false/);

    const refused = await r.client.callTool({ name: 'delete_markers', arguments: {} });
    assert.equal(refused.isError, true);
    assert.match(text(refused), /confirm=true/);
    assert.equal(stub.calls.length, 2, 'refusal never reaches the bridge');
    const deleted = structured(await r.client.callTool({ name: 'delete_markers', arguments: { confirm: true } }));
    assert.equal(deleted['deleted'], 2);
    assert.match(stub.lastCode(), /DeleteMarkersByColor\(color\)/);
    assert.match(stub.lastCode(), /local color = "All"/);

    const unknown = await r.client.callTool({ name: 'set_current_timeline', arguments: { name: 'Nope' } });
    assert.equal(unknown.isError, true);
    assert.deepEqual(structured(unknown)['known_timelines'], ['TL']);
    const switched = structured(await r.client.callTool({ name: 'set_current_timeline', arguments: { name: 'TL' } }));
    assert.equal(switched['unique_id'], 't1');
    assert.match(stub.lastCode(), /SetCurrentTimeline\(tl\)/);

    const opened = structured(await r.client.callTool({ name: 'open_project', arguments: { name: 'Other' } }));
    assert.equal(opened['saved_previous'], true);
    assert.match(stub.lastCode(), /if current and true then/);
    assert.match(stub.lastCode(), /SaveProject\(\)/);
    assert.match(stub.lastCode(), /LoadProject\(name\)/);

    const stopped = structured(await r.client.callTool({ name: 'stop_bridge', arguments: {} }));
    assert.equal(stopped['stopped'], true);
    assert.equal(stopped['session'], 'sess');
    assert.equal(stub.calls[stub.calls.length - 1]?.op, 'stop');
  } finally {
    await r.close();
  }
});

test('Phase 1: backup_project, duplicate_timeline, create_timeline, get_timeline_settings, undo_hint', async () => {
  const stub = new StubBridge().reply(
    { result: { ok: true, project: 'Demo', file_path: '/x/Demo_20260101T000000Z.drp', with_stills_and_luts: true } },
    { result: { ok: true, source: 'TL', name: 'Montage v2', unique_id: 'd1', became_current: true } },
    { result: { ok: false, error: 'DuplicateTimeline returned nil: the name may already be used by another timeline, be empty, or contain invalid characters', source: 'TL', requested_name: 'TL' } },
    { result: { ok: true, name: 'Montage v1', unique_id: 'c1', became_current: true, settings_applied: null, settings_error: null } },
    { result: { ok: true, name: 'Montage v1', unique_id: 'c2', became_current: true, settings_applied: true, settings_error: null } },
    { result: { ok: true, timeline: 'TL', timeline_unique_id: 't1', project_settings: { timelineFrameRate: 25 }, timeline_settings: {} } },
  );
  const r = await rig(stub);
  try {
    const backed = structured(await r.client.callTool({ name: 'backup_project', arguments: { output_dir: r.dirs.root } }));
    assert.equal(backed['project'], 'Demo');
    assert.equal(backed['file_path'], '/x/Demo_20260101T000000Z.drp');
    assert.match(stub.lastCode(), /ExportProject\(name, file_path, true\)/);
    assert.match(stub.lastCode(), /os\.date\("!%Y%m%dT%H%M%SZ"\)/);

    const missingDir = await r.client.callTool({ name: 'backup_project', arguments: { output_dir: path.join(r.dirs.root, 'nope') } });
    assert.equal(missingDir.isError, true);
    assert.match(text(missingDir), /does not exist/);
    assert.equal(stub.calls.length, 1, 'the missing-directory case never reached the bridge');

    const refusedDup = await r.client.callTool({ name: 'duplicate_timeline', arguments: { new_name: 'Montage v2' } });
    assert.equal(refusedDup.isError, true);
    assert.match(text(refusedDup), /confirm=true/);
    assert.equal(stub.calls.length, 1, 'refusal never reaches the bridge');
    const dup = structured(await r.client.callTool({ name: 'duplicate_timeline', arguments: { new_name: 'Montage v2', confirm: true } }));
    assert.equal(dup['became_current'], true);
    assert.match(stub.lastCode(), /DuplicateTimeline\(new_name\)/);

    const dupClash = await r.client.callTool({ name: 'duplicate_timeline', arguments: { new_name: 'TL', confirm: true } });
    assert.equal(dupClash.isError, true);
    assert.match(text(dupClash), /name may already be used/);

    const refusedCreate = await r.client.callTool({ name: 'create_timeline', arguments: { name: 'Montage v1' } });
    assert.equal(refusedCreate.isError, true);
    assert.match(text(refusedCreate), /confirm=true/);
    const created = structured(await r.client.callTool({ name: 'create_timeline', arguments: { name: 'Montage v1', confirm: true } }));
    assert.equal(created['became_current'], true);
    assert.equal(created['settings_applied'], null);
    assert.match(stub.lastCode(), /CreateEmptyTimeline\(name\)/);
    assert.ok(!stub.lastCode().includes('SetSettings'), 'no settings override when none is given');

    const createdWithSettings = structured(
      await r.client.callTool({ name: 'create_timeline', arguments: { name: 'Montage v1', confirm: true, frame_rate: 23.976, width: 3840, height: 2160 } }),
    );
    assert.equal(createdWithSettings['settings_applied'], true);
    assert.match(stub.lastCode(), /useCustomSettings = "1", timelineFrameRate = 23\.976, timelineResolutionWidth = "3840", timelineResolutionHeight = "2160"/);

    const settings = structured(await r.client.callTool({ name: 'get_timeline_settings', arguments: {} }));
    assert.equal((settings['project_settings'] as { timelineFrameRate: number }).timelineFrameRate, 25);
    assert.match(stub.lastCode(), /GetSettings\(\) or \{\}/);

    const before = structured(await r.client.callTool({ name: 'undo_hint', arguments: {} }));
    assert.equal(before['has_backup'], true, 'backup_project above recorded one');
    assert.equal((before['last_backup'] as { project: string }).project, 'Demo');
  } finally {
    await r.close();
  }
});

test('undo_hint reports no backup when none was made this session', async () => {
  const r = await rig();
  try {
    const res = structured(await r.client.callTool({ name: 'undo_hint', arguments: {} }));
    assert.equal(res['has_backup'], false);
    assert.equal(res['last_backup'], null);
    assert.match(res['advice'] as string, /No backup_project call/);
  } finally {
    await r.close();
  }
});

test('render_current_timeline validates the output directory and file name before any Lua', async () => {
  const stub = new StubBridge().reply({ result: { ok: true, timeline: 'TL', job_id: 'job-1', job: { JobId: 'job-1', OutputFilename: 'out.mov' }, format_codec: { format: 'mov', codec: 'H264' }, rendering_in_progress: true } });
  const r = await rig(stub);
  try {
    const rel = await r.client.callTool({ name: 'render_current_timeline', arguments: { output_dir: 'renders', filename: 'out' } });
    assert.equal(rel.isError, true);
    assert.match(text(rel), /absolute path/);
    const missing = await r.client.callTool({ name: 'render_current_timeline', arguments: { output_dir: path.join(r.dirs.root, 'nope'), filename: 'out' } });
    assert.equal(missing.isError, true);
    assert.match(text(missing), /does not exist/);
    // `~` resolves through config.home (the rig's loadConfig home is dirs.root), never $HOME.
    const tilde = await r.client.callTool({ name: 'render_current_timeline', arguments: { output_dir: '~/nope-tilde', filename: 'out' } });
    assert.equal(tilde.isError, true);
    assert.ok(text(tilde).includes(path.join(r.dirs.root, 'nope-tilde')), text(tilde));
    const file = path.join(r.dirs.root, 'afile');
    await fsp.writeFile(file, 'x');
    const notDir = await r.client.callTool({ name: 'render_current_timeline', arguments: { output_dir: file, filename: 'out' } });
    assert.match(text(notDir), /not a directory/);
    const badName = await r.client.callTool({ name: 'render_current_timeline', arguments: { output_dir: r.dirs.root, filename: 'a/b' } });
    assert.match(text(badName), /bare file name/);
    assert.equal(stub.calls.length, 0);

    const okRes = structured(await r.client.callTool({ name: 'render_current_timeline', arguments: { output_dir: r.dirs.root, filename: 'out "1"', preset: 'H.264 Master' } }));
    assert.equal(okRes['job_id'], 'job-1');
    assert.match(stub.lastCode(), /LoadRenderPreset\(preset\)/);
    assert.match(stub.lastCode(), /local preset = "H.264 Master"/);
    assert.match(stub.lastCode(), new RegExp(`TargetDir = "${luaString(r.dirs.root).slice(1, -1).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}", CustomName = "out \\\\"1\\\\""`));
    assert.match(stub.lastCode(), /StartRendering\(\{ job_id \}, false\)/);
    assert.ok((stub.calls[0]?.opts.timeoutMs ?? 0) >= 60_000);
  } finally {
    await r.close();
  }
});

test('capture_frame validates the parent directory, seeks when a timecode is given, and reports Lua-side refusals', async () => {
  const stub = new StubBridge().reply(
    { result: { ok: true, timeline: 'TL', timecode: '01:00:00:00', file_path: '/x/still.png' } },
    { result: { ok: true, timeline: 'TL', seek_applied: true, timecode: '01:00:00:12', file_path: '/x/still2.png' } },
    { result: { ok: false, error: 'SetCurrentTimecode returned false: the timecode is outside the timeline or not in its format (frame rate, drop-frame)' } },
  );
  const r = await rig(stub);
  try {
    const rel = await r.client.callTool({ name: 'capture_frame', arguments: { output_path: 'still.png' } });
    assert.equal(rel.isError, true);
    assert.match(text(rel), /absolute path/);

    const missingDir = await r.client.callTool({ name: 'capture_frame', arguments: { output_path: path.join(r.dirs.root, 'nope', 'still.png') } });
    assert.equal(missingDir.isError, true);
    assert.match(text(missingDir), /does not exist/);
    assert.equal(stub.calls.length, 0, 'the missing-directory case never reached the bridge');

    const noSeek = structured(await r.client.callTool({ name: 'capture_frame', arguments: { output_path: path.join(r.dirs.root, 'still.png') } }));
    assert.equal(noSeek['file_path'], '/x/still.png');
    assert.match(stub.lastCode(), /ExportCurrentFrameAsStill\(/);
    assert.ok(!stub.lastCode().includes('SetCurrentTimecode'), 'no seek when no timecode is given');

    const seeked = structured(await r.client.callTool({ name: 'capture_frame', arguments: { output_path: path.join(r.dirs.root, 'still2.png'), timecode: '01:00:00:12' } }));
    assert.equal(seeked['seek_applied'], true);
    assert.match(stub.lastCode(), /SetCurrentTimecode\("01:00:00:12"\)/);

    const badTimecode = await r.client.callTool({ name: 'capture_frame', arguments: { output_path: path.join(r.dirs.root, 'still3.png'), timecode: '99:99:99:99' } });
    assert.equal(badTimecode.isError, true);
    assert.match(text(badTimecode), /outside the timeline/);
  } finally {
    await r.close();
  }
});

test('create_bin finds-or-creates and reports the resolved bin path', async () => {
  const stub = new StubBridge().reply(
    { result: { ok: true, name: 'B-roll', parent_bin_path: '/', bin_path: '/B-roll', unique_id: 'bin1', created: true } },
    { result: { ok: true, name: 'B-roll', parent_bin_path: '/', bin_path: '/B-roll', unique_id: 'bin1', created: false } },
    { result: { ok: false, error: 'bin not found: /Nope', resolved_path: '/', available_bins: ['B-roll'] } },
  );
  const r = await rig(stub);
  try {
    const created = structured(await r.client.callTool({ name: 'create_bin', arguments: { name: 'B-roll' } }));
    assert.equal(created['created'], true);
    assert.match(stub.lastCode(), /AddSubFolder\(folder, name\)/);

    const found = structured(await r.client.callTool({ name: 'create_bin', arguments: { name: 'B-roll' } }));
    assert.equal(found['created'], false);

    const missingParent = await r.client.callTool({ name: 'create_bin', arguments: { name: 'X', parent_bin_path: '/Nope' } });
    assert.equal(missingParent.isError, true);
    assert.match(text(missingParent), /bin not found/);
  } finally {
    await r.close();
  }
});

test('import_media validates paths before any Lua and sends plain path strings, not ImportClipInfo dicts', async () => {
  const stub = new StubBridge().reply({
    result: { ok: true, bin_path: '/', requested: 1, imported_count: 1, imported: [{ name: 'icon.png', unique_id: 'm1', file_path: '/x/icon.png', type: 'Still' }] },
  });
  const r = await rig(stub);
  try {
    const rel = await r.client.callTool({ name: 'import_media', arguments: { file_paths: ['icon.png'] } });
    assert.equal(rel.isError, true);
    assert.match(text(rel), /absolute/);
    assert.equal(stub.calls.length, 0);

    const file = path.join(r.dirs.root, 'icon.png');
    await fsp.writeFile(file, 'x');
    const missing = await r.client.callTool({ name: 'import_media', arguments: { file_paths: [file, path.join(r.dirs.root, 'nope.png')] } });
    assert.equal(missing.isError, true);
    assert.match(text(missing), /does not exist/);
    assert.equal(stub.calls.length, 0);

    const ok = structured(await r.client.callTool({ name: 'import_media', arguments: { file_paths: [file] } }));
    assert.equal(ok['imported_count'], 1);
    assert.match(stub.lastCode(), /ImportMedia\(paths\)/);
    assert.ok(!stub.lastCode().includes('FilePath'), 'sends plain path strings, never an ImportClipInfo dict');
  } finally {
    await r.close();
  }
});

test('append_clips finds clips by unique_id, never sends recordFrame, and surfaces a missing track or clip', async () => {
  const stub = new StubBridge().reply(
    { result: { ok: false, error: 'video track 3 does not exist: the timeline has 1 video track(s)', track_count: 1 } },
    { result: { ok: false, error: 'media pool item(s) not found by unique_id: nope', missing: ['nope'] } },
    { result: { ok: true, timeline: 'TL', track_index: 1, requested: 2, appended: 2, items: [{ name: 'a', start: 90000, end: 90049, duration: 50 }, { name: 'b', start: 90050, end: 90074, duration: 25 }] } },
  );
  const r = await rig(stub);
  try {
    const badTrack = await r.client.callTool({ name: 'append_clips', arguments: { clips: [{ unique_id: 'c1' }], track_index: 3 } });
    assert.equal(badTrack.isError, true);
    assert.match(text(badTrack), /video track 3 does not exist/);

    const badClip = await r.client.callTool({ name: 'append_clips', arguments: { clips: [{ unique_id: 'nope' }] } });
    assert.equal(badClip.isError, true);
    assert.match(text(badClip), /not found by unique_id/);

    const ok = structured(
      await r.client.callTool({ name: 'append_clips', arguments: { clips: [{ unique_id: 'c1', start_frame: 10, end_frame: 59 }, { unique_id: 'c2' }] } }),
    );
    assert.equal(ok['appended'], 2);
    assert.match(stub.lastCode(), /unique_id = "c1", start_frame = 10, end_frame = 59/);
    assert.match(stub.lastCode(), /unique_id = "c2" \}/);
    assert.ok(!stub.lastCode().includes('recordFrame'), 'never sends recordFrame');
  } finally {
    await r.close();
  }
});

test('delete_timeline_items refuses without confirm, searches every track type and surfaces a missing id', async () => {
  const stub = new StubBridge().reply(
    { result: { ok: false, error: 'timeline item(s) not found by unique_id: nope', missing: ['nope'] } },
    { result: { ok: true, timeline: 'TL', ripple_delete: false, deleted_count: 2, deleted: ['a', 'b'] } },
  );
  const r = await rig(stub);
  try {
    const refused = await r.client.callTool({ name: 'delete_timeline_items', arguments: { unique_ids: ['c1'] } });
    assert.equal(refused.isError, true);
    assert.match(text(refused), /confirm=true/);
    assert.equal(stub.calls.length, 0, 'refusal never reaches the bridge');

    const missing = await r.client.callTool({ name: 'delete_timeline_items', arguments: { unique_ids: ['nope'], confirm: true } });
    assert.equal(missing.isError, true);
    assert.match(text(missing), /not found by unique_id/);

    const ok = structured(
      await r.client.callTool({ name: 'delete_timeline_items', arguments: { unique_ids: ['c1', 'c2'], ripple_delete: true, confirm: true } }),
    );
    assert.equal(ok['deleted_count'], 2);
    assert.deepEqual(ok['deleted'], ['a', 'b']);
    assert.match(stub.lastCode(), /local wanted = \{ "c1", "c2" \}/);
    assert.match(stub.lastCode(), /local ripple = true/);
    assert.match(stub.lastCode(), /DeleteClips\(found_items, ripple\)/);
  } finally {
    await r.close();
  }
});

test('trim_timeline_item requires start_frame or end_frame, refuses without confirm, and surfaces a not-found or SetStart/SetEnd refusal', async () => {
  const stub = new StubBridge().reply(
    { result: { ok: false, error: 'timeline item not found by unique_id: nope' } },
    { result: { ok: false, error: "SetStart returned false: the requested start frame is invalid for this item (e.g. past its current end)", unique_id: 'c1', before: { start: 10, end: 60 }, start: 10, end: 60 } },
    { result: { ok: true, timeline: 'TL', unique_id: 'c1', name: 'icon.png', before: { start: 10, end: 60, duration: 50 }, start: 20, end: 70, duration: 50 } },
  );
  const r = await rig(stub);
  try {
    const noRange = await r.client.callTool({ name: 'trim_timeline_item', arguments: { unique_id: 'c1' } });
    assert.equal(noRange.isError, true);
    assert.match(text(noRange), /start_frame or end_frame/);
    assert.equal(stub.calls.length, 0, 'validation error never reaches the bridge');

    const refused = await r.client.callTool({ name: 'trim_timeline_item', arguments: { unique_id: 'c1', start_frame: 20 } });
    assert.equal(refused.isError, true);
    assert.match(text(refused), /confirm=true/);
    assert.equal(stub.calls.length, 0, 'refusal never reaches the bridge');

    const missing = await r.client.callTool({ name: 'trim_timeline_item', arguments: { unique_id: 'nope', start_frame: 20, confirm: true } });
    assert.equal(missing.isError, true);
    assert.match(text(missing), /not found by unique_id/);

    const badStart = await r.client.callTool({ name: 'trim_timeline_item', arguments: { unique_id: 'c1', start_frame: 9999, confirm: true } });
    assert.equal(badStart.isError, true);
    assert.match(text(badStart), /SetStart returned false/);

    const ok = structured(
      await r.client.callTool({ name: 'trim_timeline_item', arguments: { unique_id: 'c1', start_frame: 20, end_frame: 70, confirm: true } }),
    );
    assert.equal(ok['start'], 20);
    assert.equal(ok['end'], 70);
    assert.match(stub.lastCode(), /item:SetStart\(20\)/);
    assert.match(stub.lastCode(), /item:SetEnd\(70\)/);
    assert.ok(stub.lastCode().indexOf('SetStart(20)') < stub.lastCode().indexOf('SetEnd(70)'), 'start is applied before end');
  } finally {
    await r.close();
  }
});

test('set_clip_properties requires at least one property, maps snake_case to Resolve keys and surfaces a not-found or SetProperties refusal', async () => {
  const stub = new StubBridge().reply(
    { result: { ok: false, error: 'timeline item not found by unique_id: nope' } },
    { result: { ok: false, error: 'SetProperties returned false: the item may not support one of the requested properties (e.g. a generator item has no Transform/Crop properties on this build)', unique_id: 'c1', before: {} } },
    { result: { ok: true, timeline: 'TL', unique_id: 'c1', name: 'icon.png', before: { ZoomX: 1, CropLeft: 0 }, after: { ZoomX: 50, CropLeft: 200 } } },
  );
  const r = await rig(stub);
  try {
    const noProps = await r.client.callTool({ name: 'set_clip_properties', arguments: { unique_id: 'c1' } });
    assert.equal(noProps.isError, true);
    assert.match(text(noProps), /at least one property/);
    assert.equal(stub.calls.length, 0, 'validation error never reaches the bridge');

    const missing = await r.client.callTool({ name: 'set_clip_properties', arguments: { unique_id: 'nope', opacity: 50 } });
    assert.equal(missing.isError, true);
    assert.match(text(missing), /not found by unique_id/);

    const refused = await r.client.callTool({ name: 'set_clip_properties', arguments: { unique_id: 'c1', zoom_x: 1000 } });
    assert.equal(refused.isError, true);
    assert.match(text(refused), /SetProperties returned false/);

    const ok = structured(
      await r.client.callTool({ name: 'set_clip_properties', arguments: { unique_id: 'c1', zoom_x: 50, crop_left: 200, cropping_enabled: true, flip_x: true } }),
    );
    assert.deepEqual(ok['after'], { ZoomX: 50, CropLeft: 200 });
    assert.match(stub.lastCode(), /ZoomX = 50/);
    assert.match(stub.lastCode(), /CropLeft = 200/);
    assert.match(stub.lastCode(), /CroppingEnabled = true/);
    assert.match(stub.lastCode(), /FlipX = true/);
  } finally {
    await r.close();
  }
});

test('set_clip_color sends colour or ClearClipColor, surfaces missing ids and reports per-item changed/failed', async () => {
  const stub = new StubBridge().reply(
    { result: { ok: false, error: 'timeline item(s) not found by unique_id: nope', missing: ['nope'] } },
    { result: { ok: true, timeline: 'TL', color: 'Orange', changed: ['c1'], failed: ['c2'] } },
    { result: { ok: true, timeline: 'TL', color: 'None', changed: ['c1'], failed: [] } },
  );
  const r = await rig(stub);
  try {
    const missing = await r.client.callTool({ name: 'set_clip_color', arguments: { unique_ids: ['nope'], color: 'Orange' } });
    assert.equal(missing.isError, true);
    assert.match(text(missing), /not found by unique_id/);

    const ok = structured(await r.client.callTool({ name: 'set_clip_color', arguments: { unique_ids: ['c1', 'c2'], color: 'Orange' } }));
    assert.deepEqual(ok['changed'], ['c1']);
    assert.deepEqual(ok['failed'], ['c2']);
    assert.match(stub.lastCode(), /item:SetClipColor\("Orange"\)/);

    await r.client.callTool({ name: 'set_clip_color', arguments: { unique_ids: ['c1'], color: 'None' } });
    assert.match(stub.lastCode(), /item:ClearClipColor\(\)/);
  } finally {
    await r.close();
  }
});

test('set_clips_enabled sends SetClipEnabled, surfaces missing ids and reports per-item changed/failed', async () => {
  const stub = new StubBridge().reply(
    { result: { ok: false, error: 'timeline item(s) not found by unique_id: nope', missing: ['nope'] } },
    { result: { ok: true, timeline: 'TL', enabled: false, changed: ['c1', 'c2'], failed: [] } },
  );
  const r = await rig(stub);
  try {
    const missing = await r.client.callTool({ name: 'set_clips_enabled', arguments: { unique_ids: ['nope'], enabled: false } });
    assert.equal(missing.isError, true);
    assert.match(text(missing), /not found by unique_id/);

    const ok = structured(await r.client.callTool({ name: 'set_clips_enabled', arguments: { unique_ids: ['c1', 'c2'], enabled: false } }));
    assert.deepEqual(ok['changed'], ['c1', 'c2']);
    assert.match(stub.lastCode(), /local enabled = false/);
    assert.match(stub.lastCode(), /item:SetClipEnabled\(enabled\)/);
  } finally {
    await r.close();
  }
});

test('add_markers_batch adds several markers in one call and reports per-marker added/failed without failing the batch', async () => {
  const stub = new StubBridge().reply({
    result: {
      ok: true,
      timeline: 'TL',
      requested: 2,
      added_count: 1,
      added: [10],
      failed: [{ frame: 20, error: 'AddMarker returned false: the frame is occupied by another marker or lies outside the timeline' }],
    },
  });
  const r = await rig(stub);
  try {
    const ok = structured(
      await r.client.callTool({
        name: 'add_markers_batch',
        arguments: {
          markers: [
            { frame: 10, color: 'Blue', name: 'a' },
            { frame: 20, color: 'Red', name: 'b' },
          ],
        },
      }),
    );
    assert.equal(ok['added_count'], 1);
    assert.deepEqual(ok['added'], [10]);
    assert.equal((ok['failed'] as Array<Record<string, unknown>>)[0]?.['frame'], 20);
    assert.match(stub.lastCode(), /tl:AddMarker\(m\.frame, m\.color, m\.name, m\.note, m\.duration\)/);
  } finally {
    await r.close();
  }
});

test('find_clip walks every bin recursively, defaults to filename mode, and sends a plain-text (non-pattern) match', async () => {
  const stub = new StubBridge().reply(
    { result: { ok: true, query: 'clip.mp4', mode: 'filename', total: 1, limit: 50, truncated: false, clips: [{ name: 'clip.mp4', unique_id: 'c1', bin_path: '/Footage' }] } },
    { result: { ok: true, query: '01:00:00:00', mode: 'start_tc', total: 0, limit: 10, truncated: false, clips: [] } },
  );
  const r = await rig(stub);
  try {
    const byName = structured(await r.client.callTool({ name: 'find_clip', arguments: { query: 'clip.mp4' } }));
    assert.equal(byName['total'], 1);
    assert.deepEqual(byName['clips'], [{ name: 'clip.mp4', unique_id: 'c1', bin_path: '/Footage' }]);
    assert.match(stub.lastCode(), /mode = "filename"/);
    assert.match(stub.lastCode(), /string\.find\(fname, query, 1, true\)/);
    assert.match(stub.lastCode(), /GetSubFolderList\(\)/);

    const byTc = structured(await r.client.callTool({ name: 'find_clip', arguments: { query: '01:00:00:00', mode: 'start_tc', limit: 10 } }));
    assert.equal(byTc['total'], 0);
    assert.match(stub.lastCode(), /mode = "start_tc"/);
    assert.match(stub.lastCode(), /p\["Start TC"\] == query_raw/);
  } finally {
    await r.close();
  }
});

test('set_timeline_format requires at least one field, refuses without confirm, and surfaces a SetSettings refusal', async () => {
  const stub = new StubBridge().reply(
    { result: { ok: false, error: 'SetSettings returned false: the project may reject this frame rate or resolution', timeline: 'TL', before: { timelineFrameRate: 25 } } },
    { result: { ok: true, timeline: 'TL', before: { timelineFrameRate: 25, timelineResolutionWidth: 1920 }, after: { timelineFrameRate: 25, timelineResolutionWidth: 1080 } } },
  );
  const r = await rig(stub);
  try {
    const noFields = await r.client.callTool({ name: 'set_timeline_format', arguments: {} });
    assert.equal(noFields.isError, true);
    assert.match(text(noFields), /at least one/);
    assert.equal(stub.calls.length, 0, 'validation error never reaches the bridge');

    const refused = await r.client.callTool({ name: 'set_timeline_format', arguments: { width: 1080 } });
    assert.equal(refused.isError, true);
    assert.match(text(refused), /confirm=true/);
    assert.equal(stub.calls.length, 0, 'refusal never reaches the bridge');

    const rejected = await r.client.callTool({ name: 'set_timeline_format', arguments: { width: 1080, confirm: true } });
    assert.equal(rejected.isError, true);
    assert.match(text(rejected), /SetSettings returned false/);

    const ok = structured(await r.client.callTool({ name: 'set_timeline_format', arguments: { width: 1080, confirm: true } }));
    assert.deepEqual(ok['after'], { timelineFrameRate: 25, timelineResolutionWidth: 1080 });
    assert.match(stub.lastCode(), /useCustomSettings = "1", timelineResolutionWidth = "1080"/);
  } finally {
    await r.close();
  }
});

test('import_timeline_file validates the path before any Lua, refuses without confirm unless dry_run, and reports linked/missing items', async () => {
  const stub = new StubBridge().reply(
    {
      result: {
        ok: true,
        dry_run: true,
        name: 'Montage v1',
        file_path: '/x/plan.otio',
        linked_count: 1,
        missing_count: 1,
        linked: ['a.mp4'],
        missing: ['b.mp4'],
      },
    },
    {
      result: {
        ok: true,
        dry_run: false,
        name: 'Montage v1',
        unique_id: 't1',
        became_current: true,
        file_path: '/x/plan.otio',
        linked_count: 2,
        missing_count: 0,
        linked: ['a.mp4', 'b.mp4'],
        missing: [],
      },
    },
  );
  const r = await rig(stub);
  try {
    const otioPath = path.join(r.dirs.root, 'plan.otio');
    await fsp.writeFile(otioPath, '{}');

    const missingFile = await r.client.callTool({ name: 'import_timeline_file', arguments: { file_path: path.join(r.dirs.root, 'nope.otio'), confirm: true } });
    assert.equal(missingFile.isError, true);
    assert.match(text(missingFile), /does not exist/);
    assert.equal(stub.calls.length, 0, 'the missing-file case never reached the bridge');

    const refused = await r.client.callTool({ name: 'import_timeline_file', arguments: { file_path: otioPath } });
    assert.equal(refused.isError, true);
    assert.match(text(refused), /confirm=true/);
    assert.equal(stub.calls.length, 0, 'refusal never reaches the bridge');

    const dry = structured(await r.client.callTool({ name: 'import_timeline_file', arguments: { file_path: otioPath, dry_run: true } }));
    assert.equal(dry['dry_run'], true);
    assert.deepEqual(dry['linked'], ['a.mp4']);
    assert.deepEqual(dry['missing'], ['b.mp4']);
    assert.match(stub.lastCode(), /local dry_run = true/);

    const imported = structured(await r.client.callTool({ name: 'import_timeline_file', arguments: { file_path: otioPath, confirm: true, timeline_name: 'Montage v1' } }));
    assert.equal(imported['missing_count'], 0);
    assert.match(stub.lastCode(), /timelineName = "Montage v1"/);
    assert.match(stub.lastCode(), /importSourceClips = true/);
    assert.match(stub.lastCode(), /setProjectSettings = false/);
  } finally {
    await r.close();
  }
});

test('add_overlay refuses without confirm, maps composite_mode to its measured constant, and surfaces a missing track or item', async () => {
  const stub = new StubBridge().reply(
    { result: { ok: false, error: 'video track 2 does not exist: the timeline has 1 video track(s)', track_count: 1 } },
    {
      result: {
        ok: true,
        timeline: 'TL',
        track_index: 1,
        unique_id: 'ov1',
        name: 'leak.mov',
        start: 100,
        end: 150,
        duration: 50,
        properties: { CompositeMode: 5, Opacity: 80 },
      },
    },
  );
  const r = await rig(stub);
  try {
    const refused = await r.client.callTool({
      name: 'add_overlay',
      arguments: { media_unique_id: 'm1', track_index: 2, start_frame: 100, duration_frames: 50 },
    });
    assert.equal(refused.isError, true);
    assert.match(text(refused), /confirm=true/);
    assert.equal(stub.calls.length, 0, 'refusal never reaches the bridge');

    const missingTrack = await r.client.callTool({
      name: 'add_overlay',
      arguments: { media_unique_id: 'm1', track_index: 2, start_frame: 100, duration_frames: 50, confirm: true },
    });
    assert.equal(missingTrack.isError, true);
    assert.match(text(missingTrack), /video track 2 does not exist/);

    const ok = structured(
      await r.client.callTool({
        name: 'add_overlay',
        arguments: { media_unique_id: 'm1', track_index: 1, start_frame: 100, duration_frames: 50, composite_mode: 'Screen', opacity: 80, confirm: true },
      }),
    );
    assert.equal(ok['unique_id'], 'ov1');
    assert.match(stub.lastCode(), /CompositeMode = 5/);
    assert.match(stub.lastCode(), /Opacity = 80/);
    assert.match(stub.lastCode(), /AppendToTimeline/);
    assert.match(stub.lastCode(), /SetStart/);
    assert.match(stub.lastCode(), /SetEnd/);
  } finally {
    await r.close();
  }
});

test('set_cinematic_crop refuses without confirm, refuses a ratio that would not narrow the timeline, and applies bars or native+Scaling', async () => {
  const stub = new StubBridge().reply(
    { result: { ok: false, error: 'the timeline (1920x1080) is already narrower than or equal to ratio 2.39; no crop needed', width: 1920, height: 1080, target_height: 804 } },
    {
      result: {
        ok: true, mode: 'bars', ratio: 2.39, timeline: 'TL', width: 1920, height: 1080, target_height: 804,
        blanking_top: 138, blanking_bottom: 138,
        before: { Top: 0, Bottom: 1080, Left: 0, Right: 1920 },
        after: { Top: 138, Bottom: 138, Left: 0, Right: 1920 },
      },
    },
    {
      result: {
        ok: true, mode: 'native', ratio: 1.85, timeline: 'TL', width: 1920, height: 1038, target_height: 1038,
        before: { timelineResolutionHeight: '1080' }, after: { timelineResolutionHeight: '1038' },
        items_updated: ['c1', 'c2'], items_failed: ['gen1'],
      },
    },
  );
  const r = await rig(stub);
  try {
    const refused = await r.client.callTool({ name: 'set_cinematic_crop', arguments: { ratio: '2.39', mode: 'bars' } });
    assert.equal(refused.isError, true);
    assert.match(text(refused), /confirm=true/);
    assert.equal(stub.calls.length, 0, 'refusal never reaches the bridge');

    const tooNarrow = await r.client.callTool({ name: 'set_cinematic_crop', arguments: { ratio: '2.39', mode: 'bars', confirm: true } });
    assert.equal(tooNarrow.isError, true);
    assert.match(text(tooNarrow), /already narrower than or equal to ratio/);
    assert.match(stub.lastCode(), /local ratio = 2\.39/);

    const bars = structured(await r.client.callTool({ name: 'set_cinematic_crop', arguments: { ratio: '2.39', mode: 'bars', confirm: true } }));
    assert.equal(bars['blanking_top'], 138);
    assert.match(stub.lastCode(), /SetOutputBlanking/);

    const native = structured(await r.client.callTool({ name: 'set_cinematic_crop', arguments: { ratio: '1.85', mode: 'native', confirm: true } }));
    assert.deepEqual(native['items_updated'], ['c1', 'c2']);
    assert.deepEqual(native['items_failed'], ['gen1']);
    assert.match(stub.lastCode(), /Scaling = 1/);
    assert.match(stub.lastCode(), /useCustomSettings = "1"/);
  } finally {
    await r.close();
  }
});

test('list_luts walks the system and per-user LUT folders on disk, filters by query, and paginates', async () => {
  const lutRoot = await makeTempDirs('rlb-test-lut-');
  const systemLutDir = path.join(lutRoot.root, 'system-lut');
  const userLutDir = path.join(lutRoot.root, 'user-lut'); // never created: must report exists:false
  await fsp.mkdir(path.join(systemLutDir, 'Vendor'), { recursive: true });
  await fsp.writeFile(path.join(systemLutDir, 'N-Log to Rec709.cube'), '');
  await fsp.writeFile(path.join(systemLutDir, 'Vendor', 'Look.cube'), '');
  await fsp.writeFile(path.join(systemLutDir, 'notes.xml'), ''); // not a LUT extension: must be excluded
  const stub = new StubBridge();
  const r = await rig(stub, { RLB_SYSTEM_LUT_DIR: systemLutDir, RLB_USER_LUT_DIR: userLutDir });
  try {
    const all = structured(await r.client.callTool({ name: 'list_luts', arguments: {} }));
    assert.equal(all['system_dir_exists'], true);
    assert.equal(all['user_dir_exists'], false);
    assert.equal(all['total'], 2);
    assert.deepEqual((all['luts'] as Array<{ name: string }>).map((l) => l.name).sort(), ['Look.cube', 'N-Log to Rec709.cube']);
    assert.equal(stub.calls.length, 0, 'list_luts never touches the bridge');

    const filtered = structured(await r.client.callTool({ name: 'list_luts', arguments: { query: 'n-log' } }));
    assert.equal(filtered['total'], 1);

    const paged = structured(await r.client.callTool({ name: 'list_luts', arguments: { limit: 1 } }));
    assert.equal((paged['luts'] as unknown[]).length, 1);
    assert.equal(paged['truncated'], true);
  } finally {
    await r.close();
    await lutRoot.cleanup();
  }
});

test('apply_lut applies a LUT by node index, clears it with an empty path, and reports per-item changed/failed', async () => {
  const stub = new StubBridge().reply(
    { result: { changed: ['id1'], failed: [{ unique_id: 'id2', error: 'node_index 5 does not exist: this item has 2 node(s)' }], timeline: 'TL', node_index: 1, lut_path: '/luts/n-log.cube' } },
    { result: { changed: ['id1'], failed: [], timeline: 'TL', node_index: 1, lut_path: '' } },
  );
  const r = await rig(stub);
  try {
    const applied = structured(await r.client.callTool({ name: 'apply_lut', arguments: { unique_ids: ['id1', 'id2'], node_index: 1, lut_path: '/luts/n-log.cube' } }));
    assert.deepEqual(applied['changed'], ['id1']);
    assert.deepEqual(applied['failed'], [{ unique_id: 'id2', error: 'node_index 5 does not exist: this item has 2 node(s)' }]);
    assert.match(stub.lastCode(), /graph:SetLUT\(node_index, lut_path\)/);
    assert.match(stub.lastCode(), /lut_path = "\/luts\/n-log\.cube"/);

    const cleared = structured(await r.client.callTool({ name: 'apply_lut', arguments: { unique_ids: ['id1'], node_index: 1, lut_path: '' } }));
    assert.deepEqual(cleared['changed'], ['id1']);
    assert.match(stub.lastCode(), /lut_path = ""/);
  } finally {
    await r.close();
  }
});

test('apply_cdl sends slope/offset/power as CDL-formatted strings and reports per-item changed/failed', async () => {
  const stub = new StubBridge().reply({
    result: {
      changed: ['id1'], failed: [{ unique_id: 'id2', error: 'SetCDL returned false' }],
      timeline: 'TL', node_index: 2, slope: '1.100000 0.900000 1.000000', offset: '0.050000 0.000000 -0.020000', power: '1.000000 1.000000 1.000000', saturation: 1.1,
    },
  });
  const r = await rig(stub);
  try {
    const res = structured(
      await r.client.callTool({
        name: 'apply_cdl',
        arguments: { unique_ids: ['id1', 'id2'], node_index: 2, slope: [1.1, 0.9, 1.0], offset: [0.05, 0, -0.02], power: [1, 1, 1], saturation: 1.1 },
      }),
    );
    assert.deepEqual(res['changed'], ['id1']);
    assert.deepEqual(res['failed'], [{ unique_id: 'id2', error: 'SetCDL returned false' }]);
    assert.match(stub.lastCode(), /Slope = "1\.100000 0\.900000 1\.000000"/);
    assert.match(stub.lastCode(), /Saturation = 1\.1/);
  } finally {
    await r.close();
  }
});

test('apply_look maps grade_mode to its literal int and keyframe_mode to its measured constant', async () => {
  const stub = new StubBridge().reply({ result: { changed: ['id1'], failed: [], timeline: 'TL', drx_path: '/looks/cine.drx' } });
  const r = await rig(stub);
  try {
    const res = structured(
      await r.client.callTool({
        name: 'apply_look',
        arguments: { unique_ids: ['id1'], drx_path: '/looks/cine.drx', grade_mode: 'source_timecode', apply_to_all_layers: true, keyframe_mode: 'COLOR' },
      }),
    );
    assert.deepEqual(res['changed'], ['id1']);
    assert.match(stub.lastCode(), /grade_mode = 1/);
    assert.match(stub.lastCode(), /apply_to_all_layers = true/);
    assert.match(stub.lastCode(), /keyframe_mode = 1/);
    assert.match(stub.lastCode(), /ApplyGradeFromDRX/);
  } finally {
    await r.close();
  }
});

test('copy_grade copies one source onto multiple targets and surfaces CopyGrades returning false', async () => {
  const stub = new StubBridge().reply(
    { result: { source_unique_id: 'src1', target_unique_ids: ['tgt1', 'tgt2'], timeline: 'TL' } },
    { result: { ok: false, error: 'CopyGrades returned false', source_unique_id: 'src1', target_unique_ids: ['tgt1'] } },
  );
  const r = await rig(stub);
  try {
    const copied = structured(await r.client.callTool({ name: 'copy_grade', arguments: { source_unique_id: 'src1', target_unique_ids: ['tgt1', 'tgt2'] } }));
    assert.deepEqual(copied['target_unique_ids'], ['tgt1', 'tgt2']);
    assert.match(stub.lastCode(), /CopyGrades\(targets\)/);

    const failed = await r.client.callTool({ name: 'copy_grade', arguments: { source_unique_id: 'src1', target_unique_ids: ['tgt1'] } });
    assert.equal(failed.isError, true);
    assert.match(text(failed), /CopyGrades returned false/);
  } finally {
    await r.close();
  }
});

test('manage_grade_versions requires version_name/new_name where the action needs them, maps version_type, and reports the version list', async () => {
  const stub = new StubBridge().reply(
    { result: { timeline: 'TL', unique_id: 'id1', action: 'list', versions: ['Version 1'] } },
    { result: { timeline: 'TL', unique_id: 'id1', action: 'add', version_name: 'naturel', versions: ['Version 1', 'naturel'] } },
  );
  const r = await rig(stub);
  try {
    const noName = await r.client.callTool({ name: 'manage_grade_versions', arguments: { unique_id: 'id1', action: 'add' } });
    assert.equal(noName.isError, true);
    assert.match(text(noName), /version_name is required/);
    assert.equal(stub.calls.length, 0);

    const noNewName = await r.client.callTool({ name: 'manage_grade_versions', arguments: { unique_id: 'id1', action: 'rename', version_name: 'old' } });
    assert.equal(noNewName.isError, true);
    assert.match(text(noNewName), /new_name is required/);
    assert.equal(stub.calls.length, 0);

    const list = structured(await r.client.callTool({ name: 'manage_grade_versions', arguments: { unique_id: 'id1', action: 'list' } }));
    assert.deepEqual(list['versions'], ['Version 1']);
    assert.match(stub.lastCode(), /local version_type = 0/);

    const add = structured(
      await r.client.callTool({ name: 'manage_grade_versions', arguments: { unique_id: 'id1', action: 'add', version_name: 'naturel', version_type: 'remote' } }),
    );
    assert.deepEqual(add['versions'], ['Version 1', 'naturel']);
    assert.match(stub.lastCode(), /local version_type = 1/);
    assert.match(stub.lastCode(), /AddVersion\("naturel", version_type\)/);
  } finally {
    await r.close();
  }
});

test('reset_grades refuses without confirm and resets nodes, reporting per-item changed/failed', async () => {
  const stub = new StubBridge().reply({ result: { timeline: 'TL', changed: ['id1'], failed: [{ unique_id: 'id2', error: 'ResetAllGrades returned false' }] } });
  const r = await rig(stub);
  try {
    const refused = await r.client.callTool({ name: 'reset_grades', arguments: { unique_ids: ['id1', 'id2'] } });
    assert.equal(refused.isError, true);
    assert.match(text(refused), /confirm=true/);
    assert.equal(stub.calls.length, 0);

    const res = structured(await r.client.callTool({ name: 'reset_grades', arguments: { unique_ids: ['id1', 'id2'], confirm: true } }));
    assert.deepEqual(res['changed'], ['id1']);
    assert.deepEqual(res['failed'], [{ unique_id: 'id2', error: 'ResetAllGrades returned false' }]);
    assert.match(stub.lastCode(), /ResetAllGrades\(\)/);
  } finally {
    await r.close();
  }
});

test('scripting_api_docs answers from the docs dir and reports a missing one', async () => {
  const r = await rig();
  try {
    const missing = await r.client.callTool({ name: 'scripting_api_docs', arguments: { query: 'AddMarker' } });
    assert.equal(missing.isError, true);
    assert.match(text(missing), /Blackmagic scripting docs not found/);
  } finally {
    await r.close();
  }
  const r2 = await rig();
  try {
    await fsp.writeFile(path.join(r2.dirs.docsDir, 'DaVinciResolveScript.pyi'), 'class Timeline:\n\tdef AddMarker(self, frameId: int) -> bool:\n\t\t"""Creates a new marker."""\n\t\t...\n');
    const hit = structured(await r2.client.callTool({ name: 'scripting_api_docs', arguments: { query: 'AddMarker', limit: 3 } }));
    assert.equal(hit['total_matches'], 1);
    assert.equal((hit['results'] as Array<{ line: number }>)[0]?.line, 2);
  } finally {
    await r2.close();
  }
});

test('end to end through the real BridgeClient and the fake bridge', async () => {
  const dirs = await makeTempDirs();
  const fake = await startFakeBridge({
    stateDir: dirs.stateDir,
    responder: (req) => {
      if (req.op !== 'run') return { ok: true, result: { ok: true, product: 'DaVinci Resolve', version: '21.1.0.17', pid: process.pid, session: 'fake-session-1234', state_dir: dirs.stateDir, uptime_s: 3, bridge: BRIDGE_TAG, session_saved: true, start_save: { ok: true, attempts: 1, ms: 1 } } };
      if (req.code?.includes('IsStudio')) return { ok: true, result: { ok: true, product: 'DaVinci Resolve', version: '21.1.0.17', is_studio: false, current_page: 'edit', project: 'Demo' }, prints: [], ms: 1 };
      return { ok: true, result: { ok: true, name: 'Demo', unique_id: 'u1', timeline_count: 1 }, prints: [], ms: 1 };
    },
  });
  const bridge = new BridgeClient({ stateDir: dirs.stateDir, maxResponseKb: 64, pollMs: 5 });
  const r = await rig(bridge, {});
  try {
    const status = structured(await r.client.callTool({ name: 'resolve_status', arguments: {} }));
    assert.equal(status['alive'], true, JSON.stringify(status));
    assert.equal(status['current_page'], 'edit');
    assert.equal(status['state_dir_match'], true);
    const info = structured(await r.client.callTool({ name: 'get_project_info', arguments: {} }));
    assert.equal(info['name'], 'Demo');
    assert.equal(fake.requests.filter((q) => q.op === 'run').length, 2);
  } finally {
    fake.stop();
    bridge.releaseLockSync();
    await r.close();
  }
});

test('onToolFailure: one call per BridgeError with the tool name; silent on success, Lua failures and resolve_status; survives a throwing hook', async () => {
  const seen: Array<[string, string]> = [];
  let throwNext = false;
  const stub = new StubBridge().reply(
    new BridgeError('timeout', 'the bridge did not answer request abc within 3.0 s', 'wait, then retry', { id: 'abc' }),
    { result: 1, prints: [], ms: 1 },
    new BridgeError('lock_held', 'another server holds the request slot', 'stop it', { holder_pid: 1 }),
    { ok: false, error: 'request:1: boom', prints: [], ms: 1 },
  );
  const r = await rig(stub, {}, {
    onToolFailure: (err, tool) => {
      seen.push([err.kind, tool]);
      if (throwNext) throw new Error('hook exploded');
    },
  });
  try {
    const timeout = await r.client.callTool({ name: 'run_lua', arguments: { code: 'slow' } });
    assert.equal(timeout.isError, true);
    assert.match(text(timeout), /did not answer request abc.*wait, then retry/);
    assert.deepEqual(seen, [['timeout', 'run_lua']]);

    const okRes = await r.client.callTool({ name: 'run_lua', arguments: { code: 'return 1' } });
    assert.notEqual(okRes.isError, true);
    assert.equal(seen.length, 1, 'success never reports');

    throwNext = true;
    const held = await r.client.callTool({ name: 'list_timelines', arguments: {} });
    assert.equal(held.isError, true, 'a throwing hook does not change the result');
    assert.match(text(held), /another server holds the request slot: stop it/);
    assert.equal(structured(held)['kind'], 'lock_held');
    assert.deepEqual(seen[1], ['lock_held', 'list_timelines']);
    throwNext = false;

    const lua = await r.client.callTool({ name: 'run_lua', arguments: { code: 'error("boom")' } });
    assert.equal(lua.isError, true);
    const status = await r.client.callTool({ name: 'resolve_status', arguments: {} });
    assert.notEqual(status.isError, true);
    assert.equal(seen.length, 2, 'Lua-side failures and resolve_status never reach the hook');
  } finally {
    await r.close();
  }
});

test('onToolError: a non-BridgeError throw reaches it with the tool name, a BridgeError never does; survives a throwing hook', async () => {
  const errors: Array<[unknown, string]> = [];
  const failures: string[] = [];
  let throwNext = false;
  const defect = new TypeError('cannot read properties of undefined');
  const stub = new StubBridge().reply(
    defect,
    new BridgeError('timeout', 'the bridge did not answer', 'retry', {}),
    new RangeError('second defect'),
  );
  const r = await rig(stub, {}, {
    onToolFailure: (err) => failures.push(err.kind),
    onToolError: (err, tool) => {
      errors.push([err, tool]);
      if (throwNext) throw new Error('hook exploded');
    },
  });
  try {
    const bug = await r.client.callTool({ name: 'run_lua', arguments: { code: 'return 1' } });
    assert.equal(bug.isError, true);
    assert.equal(errors.length, 1);
    assert.equal(errors[0]?.[0], defect, 'the thrown value itself');
    assert.equal(errors[0]?.[1], 'run_lua');

    const bridgeFailure = await r.client.callTool({ name: 'run_lua', arguments: { code: 'return 1' } });
    assert.equal(bridgeFailure.isError, true);
    assert.equal(errors.length, 1, 'a BridgeError never reaches onToolError');
    assert.deepEqual(failures, ['timeout'], 'it goes to onToolFailure');

    throwNext = true;
    const second = await r.client.callTool({ name: 'list_timelines', arguments: {} });
    assert.equal(second.isError, true, 'a throwing hook does not change the result');
    assert.equal(errors[1]?.[1], 'list_timelines');
  } finally {
    await r.close();
  }
});
