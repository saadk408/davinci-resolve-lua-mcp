// createServer(): the McpServer with its instructions and the 49 tools. Registration and result
// shaping live here; the Lua behind each tool lives in lua.ts; talking to the bridge lives in
// protocol.ts. Handlers never throw: every failure is an isError result that names the next step.
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { Config } from './config.js';
import { expandHome, isAsciiPath, TIMEOUT_MAX_S, TIMEOUT_MIN_S } from './config.js';
import type { InstallResult } from './bridgeInstall.js';
import type { DocsIndex } from './docsSearch.js';
import type { Logger } from './log.js';
import { buildOtiozFallback, removeOtiozFallback } from './otioBundle.js';
import {
  addMarkerSnippet,
  addMarkersBatchSnippet,
  addOverlaySnippet,
  appendClipsSnippet,
  backupProjectSnippet,
  captureFrameSnippet,
  CLIP_COLORS,
  type ClipPropertyInput,
  COMPOSITE_MODES,
  type CompositeModeName,
  createBinSnippet,
  createTimelineSnippet,
  deleteMarkersSnippet,
  deleteTimelineItemsSnippet,
  duplicateTimelineSnippet,
  findClipSnippet,
  importMediaSnippet,
  importTimelineFileSnippet,
  listClipsSnippet,
  listProjectsSnippet,
  listTimelinesSnippet,
  makeVerticalVariantSnippet,
  MARKER_COLORS,
  type MarkerBatchInput,
  openProjectSnippet,
  projectInfoSnippet,
  renderSnippet,
  renderStatusSnippet,
  SCALE_MODES,
  type ScalingModeName,
  setCinematicCropSnippet,
  setClipColorSnippet,
  setClipPropertiesSnippet,
  setClipsEnabledSnippet,
  setCurrentTimelineSnippet,
  setTimelineFormatSnippet,
  statusSnippet,
  timelineItemsSnippet,
  timelineSettingsSnippet,
  TRACK_TYPES,
  trimTimelineItemSnippet,
} from './lua.js';
import type { Envelope } from './channel.js';
import { BridgeError, START_INSTRUCTION, type Bridge } from './protocol.js';
import { registerBookendTools } from './serverBookends.js';
import { registerColorTools } from './serverColor.js';
import { registerEndCardTools } from './serverEndCard.js';
import { registerFusionTemplateTools } from './serverFusionTemplate.js';
import { registerTitleTools } from './serverTitles.js';
import { anyRecord, asList, chunkError, errorText, fail, failFrom, isRecord, offsetSchema, ok, parseBinPath, type ToolResult } from './serverSupport.js';

export const SERVER_NAME = 'davinci-resolve-lua-mcp';
export const SERVER_VERSION = '0.4.0';

export const TOOL_NAMES = [
  'resolve_status',
  'run_lua',
  'get_project_info',
  'list_projects',
  'list_timelines',
  'list_media_pool_clips',
  'get_timeline_items',
  'add_marker',
  'delete_markers',
  'set_current_timeline',
  'open_project',
  'render_current_timeline',
  'get_render_status',
  'stop_bridge',
  'scripting_api_docs',
  'backup_project',
  'duplicate_timeline',
  'create_timeline',
  'get_timeline_settings',
  'undo_hint',
  'capture_frame',
  'create_bin',
  'import_media',
  'append_clips',
  'delete_timeline_items',
  'trim_timeline_item',
  'set_clip_properties',
  'set_clip_color',
  'set_clips_enabled',
  'add_markers_batch',
  'find_clip',
  'set_timeline_format',
  'import_timeline_file',
  'add_overlay',
  'set_cinematic_crop',
  'list_luts',
  'apply_lut',
  'apply_cdl',
  'apply_look',
  'copy_grade',
  'manage_grade_versions',
  'reset_grades',
  'add_title',
  'add_logo',
  'add_lower_third',
  'add_intro_outro',
  'apply_fusion_template',
  'add_end_card',
  'make_vertical_variant',
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

export const INSTRUCTIONS = `These tools control DaVinci Resolve 21.1 (free edition) on this computer through a Lua script that runs inside Resolve (the "bridge"). The bridge must be running: when a tool answers "bridge not running", the user has to open a project in Resolve and click Workspace > Scripts > resolve_mcp_bridge (Resolve's Console shows nothing; that is expected), then the call can be retried. resolve_status reports whether the bridge is alive and why not.

Prefer the purpose-built tools; use run_lua for anything they do not cover. Before writing Lua, look the method up with scripting_api_docs, and avoid the deprecated forms Blackmagic's shipped examples still use (GetSetting/SetSetting, GetItemsInTrack, index-based render-job calls, single-argument GetClipProperty).

Lua in run_lua runs inside Resolve with the live \`resolve\` global (\`fusion\` too): call methods with a colon (project:GetName()), read constants with a dot (resolve.EXPORT_AAF), treat API lists as 1-based tables (#list, for i = 1, #list) and dicts as keyed tables (GetMarkers() is keyed by frame number), use lowercase page names for OpenPage, and \`return\` a value to get it back as JSON. print output is invisible in Resolve but is captured in the result's prints.

Long synchronous API calls (RenderWithQuickExport, TranscribeAudio, Export, ArchiveProject, LoadProject on an unsaved project) block the bridge until they finish, and the bridge cannot answer Resolve's modal dialogs: start renders with render_current_timeline and poll get_render_status instead of waiting inside run_lua.

Destructive tools (delete_markers, delete_timeline_items, trim_timeline_item) require confirm=true; pass it only after the user has agreed. Results are capped (64 KB of JSON by default); list tools paginate with offset and limit, and a truncated run_lua result says so.

There is no undo for anything this server does to a project: call backup_project before a series of actions that change it (duplicate_timeline, create_timeline, set_timeline_format, import_timeline_file, add_marker, append_clips, import_media, delete_timeline_items, trim_timeline_item, set_clip_properties, set_clip_color, set_clips_enabled, add_markers_batch, add_overlay, set_cinematic_crop, apply_lut, apply_cdl, apply_look, copy_grade, manage_grade_versions, reset_grades, add_title, add_logo, add_lower_third, add_intro_outro, apply_fusion_template, add_end_card, render_current_timeline, run_lua), especially in a project that is not a scratch project. duplicate_timeline, create_timeline, set_timeline_format, delete_timeline_items, trim_timeline_item, import_timeline_file (unless dry_run is true), add_overlay, set_cinematic_crop, reset_grades, add_title, add_logo, add_lower_third, add_intro_outro, apply_fusion_template and add_end_card also require confirm=true: they add, remove or change permanent, visible content in the open project, or can silently overwrite an adjacent clip. undo_hint reports the last backup this session and how to restore one by hand.

import_media's ImportClipInfo dict form (FilePath, StartIndex, EndIndex) is unusable on this build: it silently returns no items. import_media already sends plain file paths instead, which is what actually imports; use it rather than reconstructing ImportMedia in run_lua with the .pyi's documented shape. append_clips never sends AppendToTimeline's recordFrame (it gave inconsistent results in testing): every clip lands after whatever is already on the target video track. trim_timeline_item moves an item's start and/or end to an absolute timeline frame (TimelineItem:SetStart/SetEnd); per the .pyi, extending past an adjacent item on the same track overwrites it, so check get_timeline_items first. set_clip_properties covers Transform, Crop and Opacity/CompositeEnabled/CompositeMode/Scaling only; it does not work on generator items (measured: GetProperties() returns no properties for one) and has no confirm gate since every change it makes is reported back in before/after and is reversible by calling it again. set_clip_color, set_clips_enabled and add_markers_batch likewise have no confirm gate (colour, enabled state and markers are all trivially reversible by calling again); each reports per-item changed/failed lists rather than failing the whole batch on one bad id or occupied frame. find_clip walks every Media Pool bin recursively (there is no built-in recursive search in the .pyi), matching File Name/Clip Name as a plain-text substring (mode "filename", the default) or Start TC exactly (mode "start_tc"); use create_bin instead to find or create a bin by its path. add_overlay never calls AddTrack: track_index must already exist (check get_timeline_items' video_tracks count first), and it never sends AppendToTimeline's recordFrame either, instead moving the appended item into place with SetStart/SetEnd afterward. set_cinematic_crop computes its target height from the timeline's own current width; mode "bars" sets Timeline:SetOutputBlanking (letterbox bars, measured by API call and read-back only, not by inspecting a rendered file), mode "native" shrinks the timeline resolution itself and sets every video-track item's Scaling to Crop so clips fill the narrower frame instead of letterboxing.

list_luts walks Resolve's system and per-user LUT folders on disk (there is no scripting call to read them back); the per-user folder commonly does not exist until a LUT has been copied there, which is reported as user_dir_exists:false, not an error. apply_lut has no guard against putting an N-Log LUT on a clip that is not N-Log or 10-bit, unlike the plan's eventual probe_media side; judge clip compatibility yourself until that exists. apply_look's grade_mode is a plain literal (0/1/2, not a resolve.* constant); its keyframe_mode is resolve.KEYFRAME_MODE_* (measured). copy_grade's CopyGrades gives one ok/error for the whole target batch, never a per-target list. manage_grade_versions: AddVersion does not enforce unique version names (two versions can share a name); DeleteVersionByName is measured to fail on the currently active/loaded version, so load a different version first when deleting the one in use. None of apply_lut, apply_cdl, apply_look, copy_grade or manage_grade_versions require confirm (each overwrites the same node/version slot and is reversible by applying something else); reset_grades wipes every node back to identity with no equivalent undo call, so it does.

add_title is a ripple INSERT (InsertFusionTitleIntoTimeline), always on video track 1 regardless of how many video tracks exist (there is no API to target another track, and locking track 1 just makes it return nil instead of redirecting): a clip spanning timecode is split in two and everything after that point is pushed later by the title's own duration. There is no way to place a Fusion title as a non-destructive overlay from this .pyi. style is limited to "Text+" and "Scroll" (both land a comp with a settable TextPlus tool); "Text" is not offered because it builds a Text3D group with no plain text input.

add_logo places a Media Pool image on a video track like add_overlay (AppendToTimeline + SetStart/SetEnd, never AddTrack: track_index must already exist). Its corner/margin_pct/width_pct placement is built on two measured facts, not assumptions: with Scaling=Fit, ZoomX=ZoomY=zoom, Pan=0, Tilt=0, Resolve scales the image's FULL native canvas (including any transparent padding baked into the file, which Resolve cannot see) by min(timelineWidth/assetWidth, timelineHeight/assetHeight) * zoom and centres it, pixel-verified against a decoded still; and Pan is pixels right of centre, Tilt is pixels up from centre, confirmed by rendering a still and reading it back, since the .pyi documents only the pixel-magnitude range of each, not its sign. A logo PNG with a lot of built-in transparent padding will look smaller than width_pct suggests, and margin_pct is measured to the asset's own edge, not its visible content. Omitting start_frame/duration_frames spans the whole current timeline, and the SetStart/SetEnd that places it there overwrites everything already on that track (measured in testing): give an explicit range on any track that already has content.

add_lower_third solves add_title's single biggest limitation: it builds the Fusion title on a throwaway scratch timeline, wraps it into a reusable Media Pool item with Timeline:CreateCompoundClip, then places that with add_overlay/add_logo's own AppendToTimeline + SetStart/SetEnd mechanism, so it never ripple-inserts and never has to land on video track 1 — measured to composite with real alpha transparency over whatever is on a lower track. Text/font/colour/size must be set before compounding (a placed lower third cannot be re-texted, only removed and rebuilt); x_pct/y_pct position the text through the TextPlus tool's "Center" input, measured as 0=bottom/left, 100=top/right, but because the title's default justification is left-aligned, Center is the text's left-anchored position, not its visual centre. The same whole-timeline-overwrite default and track_index requirement as add_logo apply here too.

add_intro_outro places a Media Pool clip at the start and/or end of the current timeline. The outro is a plain append (like add_overlay, always after whatever is already on the track). The intro is a true ripple insert built by hand, since no API ripple-inserts an arbitrary clip: measured that InsertFusionTitleIntoTimeline's own ripple already moves every track, not just track 1, so every item on every video/audio/subtitle track is shifted later by the intro's duration (itself measured by a reversible append-then-lift probe before anything is shifted) before the intro is moved into the opened gap with TimelineItem:SetPosition, never SetStart/SetEnd — measured that SetStart/SetEnd silently overwrites whatever real content a long-distance move happens to cross, while SetPosition relocates atomically with no such corruption. Markers are not shifted along with the intro. Requires confirm=true: the intro reorders the entire timeline.

apply_fusion_template imports an external .comp file onto one timeline item (TimelineItem:ImportFusionComp), found by unique_id across every track. Measured: it activates immediately, no separate load call needed, and a second call on the same item replaces its one existing composition instead of adding another (unmeasured on an item that already carries two or more). Whether the result composites over the clip's own footage or fully replaces it depends entirely on how comp_path was authored — this tool cannot tell which from the path alone, so test on a throwaway clip first. Requires confirm=true.

add_end_card reuses add_lower_third's exact build (scratch-timeline Fusion title, text/font/colour/size set on the TextPlus tool, Timeline:CreateCompoundClip) but, unlike add_logo/add_lower_third, has no start_frame/omit-for-whole-timeline option: duration_frames is required, the compound clip is sized to it before compounding, and placement is a plain MediaPool:AppendToTimeline with no SetStart/SetEnd override afterward, so it always lands after whatever already exists on track_index with no risk of overwriting existing content. Requires confirm=true.`;

export type { ToolResult } from './serverSupport.js';
export { asList } from './serverSupport.js';

/** The text of a result's first text block (every result here has exactly one). */
export function firstText(result: ToolResult): string {
  const first = result.content[0];
  return first && first.type === 'text' ? first.text : '';
}

export interface ServerDeps {
  config: Config;
  bridge: Bridge;
  docs: DocsIndex;
  /** Returns the latest self-install outcome (re-running the check when it can change). */
  install: () => Promise<InstallResult>;
  logger: Logger;
  /** Absolute path of the server log, for resolve_status. */
  logFile?: string | undefined;
  /**
   * Extension point for a private instrumented build: called with the BridgeError and the tool
   * name wherever a thrown BridgeError becomes an isError result (never on success, never for a
   * Lua-side failure, never from resolve_status). A throw inside the hook is logged and ignored.
   */
  onToolFailure?: ((error: BridgeError, tool: ToolName) => void) | undefined;
  /**
   * The same extension point for everything else a tool body throws (a defect, not a bridge
   * state): called with the thrown value and the tool name where guard() logs it as a bug and
   * turns it into an isError result. Never for a BridgeError. A throw inside is logged and ignored.
   */
  onToolError?: ((error: unknown, tool: ToolName) => void) | undefined;
}

// ---- server -----------------------------------------------------------------------------------

export function createServer(deps: ServerDeps): McpServer {
  const { config, bridge, docs, logger } = deps;
  const defaultTimeoutMs = config.defaultTimeoutS * 1000;

  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: INSTRUCTIONS });

  /** Run a purpose-built snippet and hand back its table, or the isError result to return. */
  async function runSnippet(
    code: string,
    timeoutMs = defaultTimeoutMs,
  ): Promise<{ data: Record<string, unknown>; env: Envelope } | { result: ToolResult }> {
    const env = await bridge.request('run', { code, timeoutMs });
    if (!env.ok) {
      return { result: fail(`Lua error inside Resolve: ${chunkError(env)}`, { error: env.error ?? null, prints: env.prints ?? [] }) };
    }
    if (env.truncated) {
      return {
        result: fail(
          `the result was too large for the response channel (${env.result_bytes ?? '?'} bytes of JSON, cap ${config.maxResponseKb} KB); use a smaller limit or offset`,
          { truncated: true, result_bytes: env.result_bytes ?? null },
        ),
      };
    }
    if (!isRecord(env.result)) {
      return { result: fail(`the Lua snippet returned ${JSON.stringify(env.result)} instead of a table; this is a server bug`, { prints: env.prints ?? [] }) };
    }
    const data = env.result;
    if (data['ok'] === false) {
      const { ok: _ok, error, ...rest } = data;
      return { result: fail(typeof error === 'string' ? error : 'the Lua snippet reported a failure without a message', rest) };
    }
    const { ok: _ok, ...rest } = data;
    return { data: rest, env };
  }

  /** Every tool body runs under guard: a thrown BridgeError becomes an isError result (and reaches onToolFailure); anything else is logged as a bug (and reaches onToolError). */
  function guard(tool: ToolName, fn: () => Promise<ToolResult>): Promise<ToolResult> {
    return fn().catch((err: unknown) => {
      if (err instanceof BridgeError) {
        try {
          deps.onToolFailure?.(err, tool);
        } catch (hookErr) {
          logger.error('onToolFailure hook threw', hookErr);
        }
      } else {
        logger.error('tool failed', err);
        try {
          deps.onToolError?.(err, tool);
        } catch (hookErr) {
          logger.error('onToolError hook threw', hookErr);
        }
      }
      return failFrom(err);
    });
  }

  // 1. resolve_status ---------------------------------------------------------------------------
  server.registerTool(
    'resolve_status',
    {
      title: 'Bridge status',
      description:
        'Reports whether the in-Resolve Lua bridge is running and reachable, with the reason when it is not (never started, stopped, Resolve gone, no reply, lock held), the bridge session (pid, start time, state directory), the platform, the self-install outcome of the two Lua scripts, configuration problems, and, when alive, the Resolve product, version, edition (Studio or free), current page and open project. Read-only; it does not start the bridge (only a click in Resolve can).',
      inputSchema: z.object({}),
      outputSchema: z.looseObject({
        alive: z.boolean(),
        reason: z.string().optional(),
        start_instruction: z.string().optional(),
        state_dir: z.string(),
        platform: z.string(),
        config_problems: z.array(z.string()),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const status = await bridge.status();
      let install: InstallResult | { outcome: string; message: string };
      try {
        install = await deps.install();
      } catch (err) {
        install = { outcome: 'error', message: errorText(err) };
      }
      const out: Record<string, unknown> = {
        alive: status.alive,
        ...(status.reason ? { reason: status.reason, detail: status.detail } : {}),
        ...(status.alive ? {} : { start_instruction: START_INSTRUCTION }),
        channel_file: status.channel_file ?? null,
        channel_mtime: status.channel_mtime ?? null,
        session: status.session ?? null,
        pid_alive: status.pid_alive ?? null,
        ping: status.ping ?? null,
        ping_ms: status.ping_ms ?? null,
        lock: status.lock,
        state_dir: status.state_dir,
        // win32: LuaJIT opens files through the ANSI C library, so a non-ASCII state dir may be unreachable from Lua.
        state_dir_ascii: isAsciiPath(config.stateDir),
        platform: config.platform,
        state_dir_match: status.state_dir_match ?? null,
        bridge_script: install,
        config: {
          scripts_dir: config.scriptsDir,
          auto_install: config.autoInstall,
          default_timeout_s: config.defaultTimeoutS,
          max_response_kb: config.maxResponseKb,
          docs_dir: config.docsDir,
          log_file: deps.logFile ?? null,
        },
        config_problems: config.problems,
        server: { name: SERVER_NAME, version: SERVER_VERSION, pid: process.pid, node: process.version },
      };
      if (status.alive) {
        try {
          const r = await runSnippet(statusSnippet(), 5000);
          if ('data' in r) Object.assign(out, r.data);
          else out['status_error'] = firstText(r.result) || 'unknown';
        } catch (err) {
          out['status_error'] = errorText(err);
        }
      }
      return ok(out);
    },
  );

  // 2. run_lua ----------------------------------------------------------------------------------
  server.registerTool(
    'run_lua',
    {
      title: 'Run Lua inside Resolve',
      description:
        'Runs a Lua 5.1 chunk inside DaVinci Resolve with the live `resolve` object and returns its first return value as JSON together with captured print output, the execution time and any error. The chunk can call any scripting-API method and change the project, so it counts as destructive. Synchronous long API calls (RenderWithQuickExport, TranscribeAudio, Export, ArchiveProject) block the bridge until they finish; use render_current_timeline and get_render_status for renders. Results over the response cap come back truncated with a preview.',
      inputSchema: z.object({
        code: z.string().min(1).max(200_000).describe('Lua 5.1 source. `resolve` is the Resolve object; `return` a value to receive it as JSON (tables become objects or arrays, userdata become placeholders).'),
        timeout_s: z
          .int()
          .min(TIMEOUT_MIN_S)
          .max(TIMEOUT_MAX_S)
          .default(config.defaultTimeoutS)
          .describe(`Seconds to wait for the bridge, ${TIMEOUT_MIN_S}..${TIMEOUT_MAX_S}. Claude Desktop has its own undocumented tool timeout, so keep chunks short.`),
      }),
      outputSchema: z.looseObject({
        ok: z.boolean(),
        result: z.unknown().optional(),
        prints: z.array(z.string()),
        ms: z.number().optional(),
        truncated: z.boolean().optional(),
        result_bytes: z.number().optional(),
        result_preview: z.string().optional(),
        error: z.unknown().optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ code, timeout_s }) =>
      guard('run_lua', async () => {
        const env = await bridge.request('run', { code, timeoutMs: timeout_s * 1000 });
        const base: Record<string, unknown> = {
          ok: env.ok,
          ms: env.ms ?? null,
          prints: env.prints ?? [],
          ...(env.prints_dropped !== undefined ? { prints_dropped: env.prints_dropped } : {}),
          ...(env.extra_returns !== undefined ? { extra_returns: env.extra_returns } : {}),
          bridge: env.bridge,
        };
        if (!env.ok) {
          return fail(`Lua error inside Resolve: ${chunkError(env)}`, { ...base, error: env.error ?? null, result: null });
        }
        if (env.truncated) {
          const bytes = env.result_bytes ?? 0;
          return ok(
            {
              ...base,
              result: null,
              truncated: true,
              result_bytes: bytes,
              result_preview: typeof env.result === 'string' ? env.result : '',
            },
            `result JSON is ${bytes} bytes, the cap is ${config.maxResponseKb} KB (RLB_MAX_RESPONSE_KB); a prefix follows in result_preview. Return less from the chunk or paginate.`,
          );
        }
        return ok({ ...base, result: env.result ?? null, truncated: false });
      }),
  );

  // 3. get_project_info -------------------------------------------------------------------------
  server.registerTool(
    'get_project_info',
    {
      title: 'Project overview',
      description:
        'Returns an overview of the open project: name and unique id, current page, database (type and name), current Media Pool folder, frame rate and resolution, timeline count, root-bin clip and sub-bin counts, and the current timeline (name, unique id, start timecode, start and end frame) when one is open. Read-only. Use list_timelines or list_media_pool_clips for the full lists.',
      inputSchema: z.object({}),
      outputSchema: z.looseObject({ name: z.string(), unique_id: z.string().optional(), timeline_count: z.number() }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () =>
      guard('get_project_info', async () => {
        const r = await runSnippet(projectInfoSnippet());
        return 'result' in r ? r.result : ok(r.data);
      }),
  );

  // 4. list_projects ----------------------------------------------------------------------------
  server.registerTool(
    'list_projects',
    {
      title: 'List projects',
      description:
        'Lists the projects in the current project-manager folder of the current database, with last-modified and creation dates and notes where Resolve provides them, and marks the open one. Read-only. It does not switch projects; use open_project for that.',
      inputSchema: z.object({}),
      outputSchema: z.looseObject({ projects: z.array(anyRecord), current: z.string().nullable().optional() }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () =>
      guard('list_projects', async () => {
        const r = await runSnippet(listProjectsSnippet());
        if ('result' in r) return r.result;
        return ok({ ...r.data, projects: asList(r.data['projects']) });
      }),
  );

  // 5. list_timelines ---------------------------------------------------------------------------
  server.registerTool(
    'list_timelines',
    {
      title: 'List timelines',
      description:
        'Lists every timeline of the open project: index, name, unique id, start and end frame, and video, audio and subtitle track counts, with the current one marked. Read-only. Use set_current_timeline to switch and get_timeline_items to read clips.',
      inputSchema: z.object({}),
      outputSchema: z.looseObject({ timelines: z.array(anyRecord), timeline_count: z.number() }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () =>
      guard('list_timelines', async () => {
        const r = await runSnippet(listTimelinesSnippet());
        if ('result' in r) return r.result;
        return ok({ ...r.data, timelines: asList(r.data['timelines']) });
      }),
  );

  // 6. list_media_pool_clips --------------------------------------------------------------------
  server.registerTool(
    'list_media_pool_clips',
    {
      title: 'List Media Pool clips',
      description:
        'Lists the clips in one Media Pool bin (default the root bin) with name, unique id, file path, duration, fps, resolution, type, frame count and clip colour, paginated with offset and limit. Read-only. An unknown bin path answers with the bins available at the last level that resolved. It does not list sub-bins recursively.',
      inputSchema: z.object({
        bin_path: z.string().max(2000).default('/').describe('Bin path from the root, segments separated by "/", e.g. "/" or "/Footage/Day 1". Bin names are matched exactly.'),
        offset: offsetSchema,
        limit: z.int().min(1).max(200).default(50).describe('Maximum clips to return, 1..200.'),
      }),
      outputSchema: z.looseObject({
        bin_path: z.string(),
        total: z.number(),
        offset: z.number(),
        limit: z.number(),
        truncated: z.boolean(),
        clips: z.array(anyRecord),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ bin_path, offset, limit }) =>
      guard('list_media_pool_clips', async () => {
        const segments = parseBinPath(bin_path);
        if ('error' in segments) return fail(segments.error);
        const r = await runSnippet(listClipsSnippet(segments, offset, limit));
        if ('result' in r) return r.result;
        return ok({ ...r.data, clips: asList(r.data['clips']) });
      }),
  );

  // 7. get_timeline_items -----------------------------------------------------------------------
  server.registerTool(
    'get_timeline_items',
    {
      title: 'List timeline items',
      description:
        'Lists the items on one track of the current timeline: name, unique id, type (video, audio, generator, transition), start, end and duration in frames (fractional when Resolve reports subframes), source start and end frames, enabled state, and the source file path when the item has a Media Pool clip. Paginated with offset and limit. Read-only. Use list_timelines for track counts.',
      inputSchema: z.object({
        track_type: z.enum(TRACK_TYPES).describe('Track type: video, audio or subtitle.'),
        track_index: z.int().min(1).max(500).describe('1-based track number, e.g. 1 for V1.'),
        offset: offsetSchema,
        limit: z.int().min(1).max(500).default(100).describe('Maximum items to return, 1..500.'),
      }),
      outputSchema: z.looseObject({
        timeline: z.string(),
        track_type: z.string(),
        track_index: z.number(),
        total: z.number(),
        offset: z.number(),
        limit: z.number(),
        truncated: z.boolean(),
        items: z.array(anyRecord),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ track_type, track_index, offset, limit }) =>
      guard('get_timeline_items', async () => {
        const r = await runSnippet(timelineItemsSnippet(track_type, track_index, offset, limit));
        if ('result' in r) return r.result;
        return ok({ ...r.data, items: asList(r.data['items']) });
      }),
  );

  // 8. add_marker -------------------------------------------------------------------------------
  server.registerTool(
    'add_marker',
    {
      title: 'Add timeline marker',
      description:
        'Adds a marker to the current timeline at a frame counted from the timeline start (frame 0 is the first frame, whatever the start timecode) and returns the marker Resolve stored. Fails when the frame already holds a marker or lies outside the timeline. Writes to the project; it does not save it. Use delete_markers to remove markers.',
      inputSchema: z.object({
        frame: z.int().min(0).max(1_000_000_000).describe('Frame relative to the timeline start (0-based).'),
        color: z.enum(MARKER_COLORS).describe('One of the 16 Resolve marker colours.'),
        name: z.string().max(1000).describe('Marker name.'),
        note: z.string().max(4000).default('').describe('Marker note text.'),
        duration: z.int().min(1).max(1_000_000_000).default(1).describe('Marker duration in frames, at least 1.'),
      }),
      outputSchema: z.looseObject({ frame: z.number(), marker: anyRecord.nullable().optional(), timeline: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ frame, color, name, note, duration }) =>
      guard('add_marker', async () => {
        const r = await runSnippet(addMarkerSnippet(frame, color, name, note, duration));
        if ('result' in r) return r.result;
        return ok({ ...r.data, marker: r.data['marker'] ?? null });
      }),
  );

  // 9. delete_markers ---------------------------------------------------------------------------
  server.registerTool(
    'delete_markers',
    {
      title: 'Delete timeline markers',
      description:
        'Deletes every marker of one colour, or all markers when no colour is given, from the current timeline, and returns how many were removed and how many remain. Destructive and not undoable through this server: it refuses unless confirm is true. It does not delete markers on clips or in the Media Pool.',
      inputSchema: z.object({
        color: z.enum(MARKER_COLORS).optional().describe('Marker colour to delete; omit to delete all markers.'),
        confirm: z.boolean().default(false).describe('Must be true; set it only after the user has agreed to the deletion.'),
      }),
      outputSchema: z.looseObject({ color: z.string(), deleted: z.number(), remaining: z.number() }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ color, confirm }) =>
      guard('delete_markers', async () => {
        const target = color ?? 'All';
        if (!confirm) {
          return fail(`refused: deleting ${target === 'All' ? 'all markers' : `${target} markers`} needs confirm=true; ask the user, then call again with confirm=true`, { color: target });
        }
        const r = await runSnippet(deleteMarkersSnippet(target));
        return 'result' in r ? r.result : ok(r.data);
      }),
  );

  // 10. set_current_timeline --------------------------------------------------------------------
  server.registerTool(
    'set_current_timeline',
    {
      title: 'Switch timeline',
      description:
        'Makes the timeline with the given name the current timeline of the open project and returns its name, unique id and index. An unknown name answers with the known timeline names. It does not create timelines.',
      inputSchema: z.object({ name: z.string().min(1).max(500).describe('Exact timeline name as shown in the Media Pool.') }),
      outputSchema: z.looseObject({ name: z.string(), unique_id: z.string().optional(), index: z.number().optional() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ name }) =>
      guard('set_current_timeline', async () => {
        const r = await runSnippet(setCurrentTimelineSnippet(name));
        return 'result' in r ? r.result : ok(r.data);
      }),
  );

  // 11. open_project ----------------------------------------------------------------------------
  server.registerTool(
    'open_project',
    {
      title: 'Open project',
      description:
        'Loads the named project from the current project-manager folder, saving the open project first by default (LoadProject on an unsaved project can raise a dialog the bridge cannot answer). Returns the loaded project, the previous one and whether it was saved. The switch is not undoable through this server. An unknown name answers with the known project names (see list_projects).',
      inputSchema: z.object({
        name: z.string().min(1).max(500).describe('Exact project name as listed by list_projects.'),
        save_current: z.boolean().default(true).describe('Save the open project before switching (default true). false risks a modal dialog in Resolve that blocks the bridge.'),
      }),
      outputSchema: z.looseObject({ name: z.string(), unique_id: z.string().optional(), saved_previous: z.boolean().optional() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ name, save_current }) =>
      guard('open_project', async () => {
        const r = await runSnippet(openProjectSnippet(name, save_current));
        return 'result' in r ? r.result : ok(r.data);
      }),
  );

  // 12. render_current_timeline -----------------------------------------------------------------
  server.registerTool(
    'render_current_timeline',
    {
      title: 'Queue and start a render',
      description:
        'Queues a render of the current timeline into an existing output directory with the given file name, optionally after loading a named render preset, starts it without the interactive dialog, and returns the job id plus the queued job entry and the current format and codec. It returns as soon as rendering starts; poll get_render_status for progress. It does not wait for completion and does not overwrite existing files on its own. Resolve moves to the Deliver page when it renders; the tool does not switch back.',
      inputSchema: z.object({
        preset: z.string().max(200).optional().describe('Render preset name from the Deliver page; validated against the preset list. Omit to keep the current render settings.'),
        output_dir: z.string().min(1).max(4000).describe('Absolute path of an existing directory to render into ("~" is expanded).'),
        filename: z.string().min(1).max(255).describe('File name for the render (no directory separators); Resolve adds the extension.'),
      }),
      outputSchema: z.looseObject({ job_id: z.string(), job: anyRecord.nullable().optional() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ preset, output_dir, filename }) =>
      guard('render_current_timeline', async () => {
        const dir = expandHome(output_dir.trim(), config.home, config.platform);
        if (!path.isAbsolute(dir)) return fail(`output_dir must be an absolute path, got ${JSON.stringify(output_dir)}`);
        try {
          const st = await fsp.stat(dir);
          if (!st.isDirectory()) return fail(`output_dir ${dir} is not a directory`);
        } catch {
          return fail(`output_dir ${dir} does not exist; create it first (the server never creates directories)`);
        }
        if (/[/\\]/.test(filename) || filename === '.' || filename === '..') return fail(`filename must be a bare file name without directory separators, got ${JSON.stringify(filename)}`);
        const r = await runSnippet(renderSnippet(preset, dir, filename), Math.max(defaultTimeoutMs, 60_000));
        if ('result' in r) return r.result;
        return ok({ ...r.data, job: r.data['job'] ?? null });
      }),
  );

  // 13. get_render_status -----------------------------------------------------------------------
  server.registerTool(
    'get_render_status',
    {
      title: 'Render job status',
      description:
        "Returns one render job's status (JobStatus such as Ready, Rendering, Complete, Cancelled or Failed; completion percentage; error text; time taken or remaining) and whether Resolve is rendering at all. Read-only. An unknown job id answers with the known job ids.",
      inputSchema: z.object({ job_id: z.string().min(1).max(200).describe('Job id returned by render_current_timeline.') }),
      outputSchema: z.looseObject({ job_id: z.string(), status: anyRecord, rendering_in_progress: z.boolean().optional() }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ job_id }) =>
      guard('get_render_status', async () => {
        const r = await runSnippet(renderStatusSnippet(job_id));
        return 'result' in r ? r.result : ok(r.data);
      }),
  );

  // 14. stop_bridge -----------------------------------------------------------------------------
  server.registerTool(
    'stop_bridge',
    {
      title: 'Stop the bridge',
      description:
        'Asks the in-Resolve bridge loop to exit cleanly (it marks its session stopped and ends the script). Afterwards every Resolve tool reports "bridge not running" until the user relaunches the script from Workspace > Scripts. It does not quit Resolve and does not touch the project.',
      inputSchema: z.object({}),
      outputSchema: z.looseObject({ stopped: z.boolean(), session: z.string().optional() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () =>
      guard('stop_bridge', async () => {
        const env = await bridge.request('stop', { timeoutMs: 5000 });
        if (!env.ok) return fail(`the bridge refused to stop: ${chunkError(env)}`);
        const result = isRecord(env.result) ? env.result : {};
        return ok({ stopped: true, session: typeof result['session'] === 'string' ? result['session'] : env.session, bridge: env.bridge });
      }),
  );

  // 15. scripting_api_docs ----------------------------------------------------------------------
  server.registerTool(
    'scripting_api_docs',
    {
      title: 'Search Resolve API docs',
      description:
        "Searches Blackmagic's shipped scripting reference for DaVinci Resolve 21.1 (DaVinciResolveScript.pyi method signatures and docstrings tagged with their class and line, TypedDict shapes, the README's sections including the lists of deprecated and unsupported calls, and the CHANGELOG) and returns the best matches with file and line. Read-only and local; it does not search the web. Hits tagged deprecated or unsupported are forms to avoid.",
      inputSchema: z.object({
        query: z.string().min(1).max(200).describe('Method name, class name or words from a docstring, e.g. "AddMarker", "Timeline markers", "render job status".'),
        limit: z.int().min(1).max(10).default(5).describe('Maximum hits to return, 1..10.'),
      }),
      outputSchema: z.looseObject({ query: z.string(), total_matches: z.number(), results: z.array(anyRecord) }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ query, limit }) =>
      guard('scripting_api_docs', async () => {
        const r = await docs.search(query, limit);
        if (!r.ok) return fail(r.error, { docs_dir: r.docs_dir });
        const { ok: _ok, ...rest } = r;
        return ok(rest);
      }),
  );

  // 16. backup_project ---------------------------------------------------------------------------
  let lastBackup: { project: string; file_path: string; at: string } | undefined;
  server.registerTool(
    'backup_project',
    {
      title: 'Back up the project',
      description:
        'Exports the open project to a timestamped .drp file (with stills and LUTs) in an existing output directory, using ProjectManager:ExportProject. Never overwrites an existing file: the name carries the project name and a UTC timestamp. Not destructive; useful before a series of actions that change the project (duplicate_timeline, create_timeline, render_current_timeline, run_lua), since nothing here can be undone through this server.',
      inputSchema: z.object({
        output_dir: z.string().min(1).max(4000).describe('Absolute path of an existing directory to write the .drp into ("~" is expanded).'),
      }),
      outputSchema: z.looseObject({ project: z.string(), file_path: z.string(), with_stills_and_luts: z.boolean().optional() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ output_dir }) =>
      guard('backup_project', async () => {
        const dir = expandHome(output_dir.trim(), config.home, config.platform);
        if (!path.isAbsolute(dir)) return fail(`output_dir must be an absolute path, got ${JSON.stringify(output_dir)}`);
        try {
          const st = await fsp.stat(dir);
          if (!st.isDirectory()) return fail(`output_dir ${dir} is not a directory`);
        } catch {
          return fail(`output_dir ${dir} does not exist; create it first (the server never creates directories)`);
        }
        const r = await runSnippet(backupProjectSnippet(dir));
        if ('result' in r) return r.result;
        if (typeof r.data['project'] === 'string' && typeof r.data['file_path'] === 'string') {
          lastBackup = { project: r.data['project'], file_path: r.data['file_path'], at: new Date().toISOString() };
        }
        return ok(r.data);
      }),
  );

  // 17. duplicate_timeline ------------------------------------------------------------------------
  server.registerTool(
    'duplicate_timeline',
    {
      title: 'Duplicate the current timeline',
      description:
        'Duplicates the current timeline under a new name (Timeline:DuplicateTimeline) and reports whether the duplicate became the current timeline. Use it to version a montage (e.g. "Montage v2") before changing it, instead of editing a timeline in place. Adds a permanent, visible timeline to the open project: refuses unless confirm is true. An existing, empty or invalid new_name makes Resolve return no timeline.',
      inputSchema: z.object({
        new_name: z.string().min(1).max(500).describe('Name for the duplicate, e.g. "Montage v2".'),
        confirm: z.boolean().default(false).describe('Must be true; set it only after the user has agreed to add this timeline.'),
      }),
      outputSchema: z.looseObject({ source: z.string(), name: z.string().optional(), unique_id: z.string().optional(), became_current: z.boolean().optional() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ new_name, confirm }) =>
      guard('duplicate_timeline', async () => {
        if (!confirm) return fail(`refused: duplicating the current timeline as ${JSON.stringify(new_name)} needs confirm=true; ask the user, then call again with confirm=true`, { requested_name: new_name });
        const r = await runSnippet(duplicateTimelineSnippet(new_name));
        return 'result' in r ? r.result : ok(r.data);
      }),
  );

  // 18. create_timeline ---------------------------------------------------------------------------
  server.registerTool(
    'create_timeline',
    {
      title: 'Create an empty timeline',
      description:
        'Creates a new, empty timeline (MediaPool:CreateEmptyTimeline) and makes it current, optionally overriding its frame rate and/or resolution (MediaPool makes the override "custom" for this timeline only; the project\'s defaults apply when none are given). Adds a permanent, visible timeline to the open project: refuses unless confirm is true. An empty, already-used or invalid name makes Resolve return no timeline.',
      inputSchema: z.object({
        name: z.string().min(1).max(500).describe('Name for the new timeline.'),
        frame_rate: z.number().positive().max(1000).optional().describe('Frame rate, e.g. 23.976, 25, 29.97. Omit to keep the project default.'),
        width: z.int().min(1).max(100_000).optional().describe('Resolution width in pixels. Omit to keep the project default.'),
        height: z.int().min(1).max(100_000).optional().describe('Resolution height in pixels. Omit to keep the project default.'),
        confirm: z.boolean().default(false).describe('Must be true; set it only after the user has agreed to add this timeline.'),
      }),
      outputSchema: z.looseObject({
        name: z.string().optional(),
        unique_id: z.string().optional(),
        became_current: z.boolean().optional(),
        settings_applied: z.boolean().nullable().optional(),
        settings_error: z.string().nullable().optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ name, frame_rate, width, height, confirm }) =>
      guard('create_timeline', async () => {
        if (!confirm) return fail(`refused: creating a timeline named ${JSON.stringify(name)} needs confirm=true; ask the user, then call again with confirm=true`, { requested_name: name });
        const r = await runSnippet(createTimelineSnippet(name, { frameRate: frame_rate, width, height }));
        if ('result' in r) return r.result;
        return ok({ ...r.data, settings_applied: r.data['settings_applied'] ?? null, settings_error: r.data['settings_error'] ?? null });
      }),
  );

  // 19. get_timeline_settings ----------------------------------------------------------------------
  server.registerTool(
    'get_timeline_settings',
    {
      title: 'Timeline and project settings',
      description:
        'Reads frame rate, resolution (edit and output) and colour science/colour space settings for the current timeline and for the project, side by side (project:GetSettings() and timeline:GetSettings(), the keys that matter for montage work). A timeline key missing from its dict means it follows the project default (useCustomSettings is "0"). Read-only.',
      inputSchema: z.object({}),
      outputSchema: z.looseObject({ timeline: z.string(), project_settings: anyRecord, timeline_settings: anyRecord }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () =>
      guard('get_timeline_settings', async () => {
        const r = await runSnippet(timelineSettingsSnippet());
        return 'result' in r ? r.result : ok(r.data);
      }),
  );

  // 20. undo_hint -----------------------------------------------------------------------------------
  server.registerTool(
    'undo_hint',
    {
      title: 'How to undo',
      description:
        'Reports the last backup_project call made this session (project, file path, when) and how to go back manually: there is no scripting undo API, so reverting means restoring a .drp backup (File > Restore Project in Resolve, or ProjectManager:ImportProject/RestoreProject) or switching back to an earlier timeline version with set_current_timeline. Read-only and local; it does not call Resolve.',
      inputSchema: z.object({}),
      outputSchema: z.looseObject({ has_backup: z.boolean(), last_backup: anyRecord.nullable().optional(), advice: z.string() }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    () =>
      guard('undo_hint', async () =>
        Promise.resolve(
          ok({
            has_backup: lastBackup !== undefined,
            last_backup: lastBackup ?? null,
            advice: lastBackup
              ? `Restore ${lastBackup.file_path} (File > Restore Project in Resolve, or ProjectManager:ImportProject/RestoreProject) to go back to the state at ${lastBackup.at}. A newer edit this session that happened after that backup is not covered: call backup_project again before further changes.`
              : 'No backup_project call has been made this session: there is nothing recorded to restore. Resolve has no scripting undo API; call backup_project before changing a project that is not a scratch project.',
          }),
        ),
      ),
  );

  // 21. capture_frame -------------------------------------------------------------------------
  server.registerTool(
    'capture_frame',
    {
      title: 'Capture the current frame as a still',
      description:
        'Exports the current frame of the current timeline as a still image (Project:ExportCurrentFrameAsStill) to an existing, writable path, optionally seeking the timeline to a timecode first (Timeline:SetCurrentTimecode). Only .png is measured working; it may overwrite an existing file at output_path. Lets Claude look at a point on the timeline instead of only reading its structure.',
      inputSchema: z.object({
        output_path: z.string().min(1).max(4000).describe('Absolute file path to write the still to ("~" is expanded); the parent directory must already exist. ".png" is the measured-working extension.'),
        timecode: z.string().min(1).max(32).optional().describe('Timecode to seek to first, in the current timeline\'s own format, e.g. "01:00:00:12" (get_timeline_items or run_lua\'s tl:GetCurrentTimecode()/GetStartTimecode() show the format in use). Omit to capture wherever the playhead already is.'),
      }),
      outputSchema: z.looseObject({ file_path: z.string(), timeline: z.string(), timecode: z.string().optional(), seek_applied: z.boolean().optional() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ output_path, timecode }) =>
      guard('capture_frame', async () => {
        const file = expandHome(output_path.trim(), config.home, config.platform);
        if (!path.isAbsolute(file)) return fail(`output_path must be an absolute path, got ${JSON.stringify(output_path)}`);
        const dir = path.dirname(file);
        try {
          const st = await fsp.stat(dir);
          if (!st.isDirectory()) return fail(`the parent directory ${dir} is not a directory`);
        } catch {
          return fail(`the parent directory ${dir} does not exist; create it first (the server never creates directories)`);
        }
        const r = await runSnippet(captureFrameSnippet(file, timecode));
        return 'result' in r ? r.result : ok(r.data);
      }),
  );

  // 22. create_bin ----------------------------------------------------------------------------
  server.registerTool(
    'create_bin',
    {
      title: 'Create (or find) a Media Pool bin',
      description:
        'Finds or creates a sub-bin by name under a bin path (MediaPool:AddSubFolder). Idempotent: an existing sub-bin with the same name under the same parent is returned as-is, not duplicated, even though AddSubFolder itself would happily create a second one with the same name. Not destructive.',
      inputSchema: z.object({
        name: z.string().min(1).max(500).describe('Name for the new bin.'),
        parent_bin_path: z.string().max(2000).default('/').describe('Parent bin path from the root, segments separated by "/", e.g. "/" or "/Footage". Bin names are matched exactly.'),
      }),
      outputSchema: z.looseObject({ name: z.string(), bin_path: z.string(), unique_id: z.string(), created: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ name, parent_bin_path }) =>
      guard('create_bin', async () => {
        const segments = parseBinPath(parent_bin_path);
        if ('error' in segments) return fail(segments.error);
        const r = await runSnippet(createBinSnippet(name, segments));
        return 'result' in r ? r.result : ok(r.data);
      }),
  );

  // 23. import_media ----------------------------------------------------------------------------
  server.registerTool(
    'import_media',
    {
      title: 'Import media files',
      description:
        'Imports existing files into the Media Pool (MediaPool:ImportMedia) under a bin path (default the root bin), and returns the new clips with name, unique id, file path and type. A path Resolve could not import is simply missing from the result, with no per-path reason. Not destructive, but it adds clips to the project; it never deletes or replaces an existing clip.',
      inputSchema: z.object({
        file_paths: z.array(z.string().min(1).max(4000)).min(1).max(50).describe('Absolute file paths to import ("~" is expanded in each); image sequences and their frame-range options are not supported here.'),
        bin_path: z.string().max(2000).default('/').describe('Bin path to import into, from the root, segments separated by "/". An unknown bin answers with the bins available at the last level that resolved; use create_bin first if it should not exist yet.'),
      }),
      outputSchema: z.looseObject({ bin_path: z.string(), requested: z.number(), imported_count: z.number(), imported: z.array(anyRecord) }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ file_paths, bin_path }) =>
      guard('import_media', async () => {
        const segments = parseBinPath(bin_path);
        if ('error' in segments) return fail(segments.error);
        const resolved: string[] = [];
        for (const raw of file_paths) {
          const file = expandHome(raw.trim(), config.home, config.platform);
          if (!path.isAbsolute(file)) return fail(`every file path must be absolute, got ${JSON.stringify(raw)}`);
          try {
            const st = await fsp.stat(file);
            if (!st.isFile()) return fail(`${file} is not a file`);
          } catch {
            return fail(`${file} does not exist`);
          }
          resolved.push(file);
        }
        const r = await runSnippet(importMediaSnippet(resolved, segments));
        if ('result' in r) return r.result;
        return ok({ ...r.data, imported: asList(r.data['imported']) });
      }),
  );

  // 24. append_clips ----------------------------------------------------------------------------
  server.registerTool(
    'append_clips',
    {
      title: 'Append clips to the timeline',
      description:
        'Appends one or more Media Pool clips (by unique_id, e.g. from import_media or list_media_pool_clips) to one existing video track of the current timeline, in order, each after whatever is already on that track (MediaPool:AppendToTimeline; it never positions a clip at a chosen record point). An optional per-clip start_frame/end_frame trims to a source range; omitting both uses the clip\'s full length. Adds permanent content to the current timeline; it does not create a track or a timeline.',
      inputSchema: z.object({
        clips: z
          .array(
            z.object({
              unique_id: z.string().min(1).max(200).describe('MediaPoolItem unique_id.'),
              start_frame: z.number().min(0).optional().describe('Source start frame (optional; omit for the clip\'s own start).'),
              end_frame: z.number().min(0).optional().describe('Source end frame (optional; omit for the clip\'s own end).'),
            }),
          )
          .min(1)
          .max(100)
          .describe('Clips to append, in order.'),
        track_index: z.int().min(1).max(500).default(1).describe('1-based video track to append onto, e.g. 1 for V1; it must already exist.'),
      }),
      outputSchema: z.looseObject({ timeline: z.string(), track_index: z.number(), requested: z.number(), appended: z.number(), items: z.array(anyRecord) }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ clips, track_index }) =>
      guard('append_clips', async () => {
        const specs = clips.map((c) => {
          const spec: { uniqueId: string; startFrame?: number; endFrame?: number } = { uniqueId: c.unique_id };
          if (c.start_frame !== undefined) spec.startFrame = c.start_frame;
          if (c.end_frame !== undefined) spec.endFrame = c.end_frame;
          return spec;
        });
        const r = await runSnippet(appendClipsSnippet(specs, track_index));
        if ('result' in r) return r.result;
        return ok({ ...r.data, items: asList(r.data['items']) });
      }),
  );

  // 25. delete_timeline_items --------------------------------------------------------------------
  server.registerTool(
    'delete_timeline_items',
    {
      title: 'Delete timeline items',
      description:
        'Removes one or more clips from the current timeline by unique_id (from get_timeline_items), searched across every video, audio and subtitle track (Timeline:DeleteClips). ripple_delete closes the gap on each track by shifting later items earlier; the default leaves a gap. Destructive and not undoable through this server: it refuses unless confirm is true. It does not delete the underlying Media Pool clip.',
      inputSchema: z.object({
        unique_ids: z.array(z.string().min(1).max(200)).min(1).max(200).describe('TimelineItem unique_id values to remove, from get_timeline_items.'),
        ripple_delete: z.boolean().default(false).describe('true shifts later items on each affected track earlier to close the gap; false (default) leaves a gap.'),
        confirm: z.boolean().default(false).describe('Must be true; set it only after the user has agreed to the deletion.'),
      }),
      outputSchema: z.looseObject({ timeline: z.string(), ripple_delete: z.boolean(), deleted_count: z.number(), deleted: z.array(z.string()) }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ unique_ids, ripple_delete, confirm }) =>
      guard('delete_timeline_items', async () => {
        if (!confirm) return fail(`refused: deleting ${unique_ids.length} timeline item(s) needs confirm=true; ask the user, then call again with confirm=true`, { unique_ids });
        const r = await runSnippet(deleteTimelineItemsSnippet(unique_ids, ripple_delete));
        if ('result' in r) return r.result;
        return ok({ ...r.data, deleted: asList(r.data['deleted']) });
      }),
  );

  // 26. trim_timeline_item ------------------------------------------------------------------------
  server.registerTool(
    'trim_timeline_item',
    {
      title: 'Trim a timeline item',
      description:
        "Moves a timeline item's start and/or end to a new absolute timeline frame (TimelineItem:SetStart/SetEnd), found by unique_id (from get_timeline_items) across every video, audio and subtitle track. Works on any item type (clip, generator, transition). Extending a new start or end past an adjacent item on the same track overwrites it, per Blackmagic's own docs: not undoable through this server, so it refuses unless confirm is true.",
      inputSchema: z.object({
        unique_id: z.string().min(1).max(200).describe('TimelineItem unique_id to trim, from get_timeline_items.'),
        start_frame: z.number().optional().describe('New start position on the timeline, in absolute frames. Omit to leave the start unchanged.'),
        end_frame: z.number().optional().describe('New end position on the timeline, in absolute frames. Omit to leave the end unchanged.'),
        confirm: z.boolean().default(false).describe('Must be true; set it only after the user has agreed to the trim.'),
      }),
      outputSchema: z.looseObject({
        timeline: z.string(),
        unique_id: z.string(),
        name: z.string().optional(),
        before: anyRecord.optional(),
        start: z.number().optional(),
        end: z.number().optional(),
        duration: z.number().optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ unique_id, start_frame, end_frame, confirm }) =>
      guard('trim_timeline_item', async () => {
        if (start_frame === undefined && end_frame === undefined) return fail('start_frame or end_frame (or both) must be given');
        if (!confirm) return fail(`refused: trimming timeline item ${JSON.stringify(unique_id)} needs confirm=true; ask the user, then call again with confirm=true`, { unique_id });
        const r = await runSnippet(trimTimelineItemSnippet(unique_id, start_frame, end_frame));
        return 'result' in r ? r.result : ok(r.data);
      }),
  );

  // 27. set_clip_properties -----------------------------------------------------------------------
  server.registerTool(
    'set_clip_properties',
    {
      title: 'Set timeline item properties',
      description:
        `Sets one or more Transform, Crop, Opacity/CompositeEnabled/CompositeMode/Scaling properties of a timeline item (TimelineItem:SetProperties), found by unique_id (from get_timeline_items) across every video, audio and subtitle track, and returns the properties before and after. Only this measured-working subset is exposed; audio, lens correction and retiming keys are not covered. Does not work on generator items. Not gated by confirm: every value is reported back and reversible by calling again. composite_mode accepts: ${Object.keys(COMPOSITE_MODES).join(', ')}. scaling accepts: ${Object.keys(SCALE_MODES).join(', ')}.`,
      inputSchema: z.object({
        unique_id: z.string().min(1).max(200).describe('TimelineItem unique_id to change, from get_timeline_items.'),
        transform_enabled: z.boolean().optional().describe('Enable/disable the Transform filter section.'),
        pan: z.number().optional().describe('Horizontal position, -4*width to 4*width.'),
        tilt: z.number().optional().describe('Vertical position, -4*height to 4*height.'),
        zoom_x: z.number().optional().describe('Horizontal zoom, 0.0 to 100.0 per Blackmagic\'s docs; measured default is 1.0 (no zoom) and Resolve clamps a larger value rather than refusing it.'),
        zoom_y: z.number().optional().describe('Vertical zoom, 0.0 to 100.0 per Blackmagic\'s docs; measured default is 1.0 (no zoom).'),
        zoom_gang: z.boolean().optional().describe('Gang zoom_x and zoom_y together.'),
        rotation_angle: z.number().optional().describe('Rotation in degrees, -360.0 to 360.0.'),
        anchor_point_x: z.number().optional().describe('Rotation/zoom pivot, horizontal, -4*width to 4*width.'),
        anchor_point_y: z.number().optional().describe('Rotation/zoom pivot, vertical, -4*height to 4*height.'),
        flip_x: z.boolean().optional().describe('Flip horizontally.'),
        flip_y: z.boolean().optional().describe('Flip vertically.'),
        cropping_enabled: z.boolean().optional().describe('Enable/disable the Cropping filter section.'),
        crop_left: z.number().optional().describe('Pixels cropped from the left, 0.0 to the frame width.'),
        crop_right: z.number().optional().describe('Pixels cropped from the right, 0.0 to the frame width.'),
        crop_top: z.number().optional().describe('Pixels cropped from the top, 0.0 to the frame height.'),
        crop_bottom: z.number().optional().describe('Pixels cropped from the bottom, 0.0 to the frame height.'),
        crop_softness: z.number().optional().describe('Crop edge softness, -100.0 to 100.0.'),
        crop_retain: z.boolean().optional().describe('Retain image position when cropping.'),
        composite_enabled: z.boolean().optional().describe('Enable/disable the Composite filter section.'),
        composite_mode: z.enum(Object.keys(COMPOSITE_MODES) as [CompositeModeName, ...CompositeModeName[]]).optional().describe('Blend mode (resolve.COMPOSITE_* constant, measured).'),
        opacity: z.number().optional().describe('0.0 to 100.0.'),
        scaling: z.enum(Object.keys(SCALE_MODES) as [ScalingModeName, ...ScalingModeName[]]).optional().describe('How the clip fills a frame that does not match its source (resolve.SCALE_* constant, measured).'),
      }),
      outputSchema: z.looseObject({
        timeline: z.string(),
        unique_id: z.string(),
        name: z.string().optional(),
        before: anyRecord.optional(),
        after: anyRecord.optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) =>
      guard('set_clip_properties', async () => {
        const { unique_id, ...rest } = args;
        const properties: ClipPropertyInput = {};
        if (rest.transform_enabled !== undefined) properties.transformEnabled = rest.transform_enabled;
        if (rest.pan !== undefined) properties.pan = rest.pan;
        if (rest.tilt !== undefined) properties.tilt = rest.tilt;
        if (rest.zoom_x !== undefined) properties.zoomX = rest.zoom_x;
        if (rest.zoom_y !== undefined) properties.zoomY = rest.zoom_y;
        if (rest.zoom_gang !== undefined) properties.zoomGang = rest.zoom_gang;
        if (rest.rotation_angle !== undefined) properties.rotationAngle = rest.rotation_angle;
        if (rest.anchor_point_x !== undefined) properties.anchorPointX = rest.anchor_point_x;
        if (rest.anchor_point_y !== undefined) properties.anchorPointY = rest.anchor_point_y;
        if (rest.flip_x !== undefined) properties.flipX = rest.flip_x;
        if (rest.flip_y !== undefined) properties.flipY = rest.flip_y;
        if (rest.cropping_enabled !== undefined) properties.croppingEnabled = rest.cropping_enabled;
        if (rest.crop_left !== undefined) properties.cropLeft = rest.crop_left;
        if (rest.crop_right !== undefined) properties.cropRight = rest.crop_right;
        if (rest.crop_top !== undefined) properties.cropTop = rest.crop_top;
        if (rest.crop_bottom !== undefined) properties.cropBottom = rest.crop_bottom;
        if (rest.crop_softness !== undefined) properties.cropSoftness = rest.crop_softness;
        if (rest.crop_retain !== undefined) properties.cropRetain = rest.crop_retain;
        if (rest.composite_enabled !== undefined) properties.compositeEnabled = rest.composite_enabled;
        if (rest.composite_mode !== undefined) properties.compositeMode = COMPOSITE_MODES[rest.composite_mode];
        if (rest.opacity !== undefined) properties.opacity = rest.opacity;
        if (rest.scaling !== undefined) properties.scaling = SCALE_MODES[rest.scaling];
        if (Object.keys(properties).length === 0) return fail('at least one property must be given');
        const r = await runSnippet(setClipPropertiesSnippet(unique_id, properties));
        return 'result' in r ? r.result : ok(r.data);
      }),
  );

  // 28. set_clip_color ----------------------------------------------------------------------------
  server.registerTool(
    'set_clip_color',
    {
      title: 'Set timeline item colour',
      description:
        'Sets or clears the colour tag of one or more timeline items (TimelineItem:SetClipColor/ClearClipColor), found by unique_id (from get_timeline_items) across every video, audio and subtitle track. "None" clears the colour. Not gated by confirm: the colour is reversible by calling again. Reports per-item changed/failed lists rather than failing the whole batch on one bad id.',
      inputSchema: z.object({
        unique_ids: z.array(z.string().min(1).max(200)).min(1).max(200).describe('TimelineItem unique_id values to recolour, from get_timeline_items.'),
        color: z.enum([...CLIP_COLORS, 'None']).describe('One of the 16 Resolve clip colours, or "None" to clear it.'),
      }),
      outputSchema: z.looseObject({ timeline: z.string(), color: z.string(), changed: z.array(z.string()), failed: z.array(z.string()) }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ unique_ids, color }) =>
      guard('set_clip_color', async () => {
        const r = await runSnippet(setClipColorSnippet(unique_ids, color));
        if ('result' in r) return r.result;
        return ok({ ...r.data, changed: asList(r.data['changed']), failed: asList(r.data['failed']) });
      }),
  );

  // 29. set_clips_enabled --------------------------------------------------------------------------
  server.registerTool(
    'set_clips_enabled',
    {
      title: 'Enable or disable timeline items',
      description:
        'Enables or disables one or more timeline items (TimelineItem:SetClipEnabled), found by unique_id (from get_timeline_items) across every video, audio and subtitle track. A disabled item is skipped on playback and render but stays on the timeline. Not gated by confirm: the state is reversible by calling again. Reports per-item changed/failed lists rather than failing the whole batch on one bad id.',
      inputSchema: z.object({
        unique_ids: z.array(z.string().min(1).max(200)).min(1).max(200).describe('TimelineItem unique_id values to enable/disable, from get_timeline_items.'),
        enabled: z.boolean().describe('true enables the item(s); false disables them.'),
      }),
      outputSchema: z.looseObject({ timeline: z.string(), enabled: z.boolean(), changed: z.array(z.string()), failed: z.array(z.string()) }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ unique_ids, enabled }) =>
      guard('set_clips_enabled', async () => {
        const r = await runSnippet(setClipsEnabledSnippet(unique_ids, enabled));
        if ('result' in r) return r.result;
        return ok({ ...r.data, changed: asList(r.data['changed']), failed: asList(r.data['failed']) });
      }),
  );

  // 30. add_markers_batch ---------------------------------------------------------------------------
  server.registerTool(
    'add_markers_batch',
    {
      title: 'Add several timeline markers',
      description:
        'Adds several markers to the current timeline in one call (Timeline:AddMarker in a loop), each at a frame counted from the timeline start. A marker whose frame already holds one, or lies outside the timeline, fails on its own without failing the rest of the batch. Writes to the project; it does not save it. Use delete_markers to remove markers.',
      inputSchema: z.object({
        markers: z
          .array(
            z.object({
              frame: z.int().min(0).max(1_000_000_000).describe('Frame relative to the timeline start (0-based).'),
              color: z.enum(MARKER_COLORS).describe('One of the 16 Resolve marker colours.'),
              name: z.string().max(1000).describe('Marker name.'),
              note: z.string().max(4000).default('').describe('Marker note text.'),
              duration: z.int().min(1).max(1_000_000_000).default(1).describe('Marker duration in frames, at least 1.'),
            }),
          )
          .min(1)
          .max(200)
          .describe('Markers to add, in order.'),
      }),
      outputSchema: z.looseObject({
        timeline: z.string(),
        requested: z.number(),
        added_count: z.number(),
        added: z.array(z.number()),
        failed: z.array(anyRecord),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ markers }) =>
      guard('add_markers_batch', async () => {
        const specs: MarkerBatchInput[] = markers.map((m) => ({ frame: m.frame, color: m.color, name: m.name, note: m.note, duration: m.duration }));
        const r = await runSnippet(addMarkersBatchSnippet(specs));
        if ('result' in r) return r.result;
        return ok({ ...r.data, added: asList(r.data['added']), failed: asList(r.data['failed']) });
      }),
  );

  // 31. find_clip ------------------------------------------------------------------------------
  server.registerTool(
    'find_clip',
    {
      title: 'Find a Media Pool clip',
      description:
        'Searches every bin of the Media Pool, recursively from the root, for clips matching a query, and returns up to limit matches with their bin path and clip properties. "filename" (the default) is a case-insensitive, plain-text substring match against File Name/Clip Name; "start_tc" is an exact match against the clip\'s Start TC (e.g. "01:00:00:00"). Use create_bin to find or create a bin by path instead.',
      inputSchema: z.object({
        query: z.string().min(1).max(500).describe('Substring to search for (filename mode), or an exact Start TC string (start_tc mode).'),
        mode: z.enum(['filename', 'start_tc']).default('filename').describe('"filename" (default) or "start_tc".'),
        limit: z.int().min(1).max(200).default(50).describe('Maximum matches to return, 1..200.'),
      }),
      outputSchema: z.looseObject({ query: z.string(), mode: z.string(), total: z.number(), limit: z.number(), truncated: z.boolean(), clips: z.array(anyRecord) }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ query, mode, limit }) =>
      guard('find_clip', async () => {
        const r = await runSnippet(findClipSnippet(query, mode, limit));
        if ('result' in r) return r.result;
        return ok({ ...r.data, clips: asList(r.data['clips']) });
      }),
  );

  // 32. set_timeline_format ----------------------------------------------------------------------
  server.registerTool(
    'set_timeline_format',
    {
      title: 'Set the current timeline\'s format',
      description:
        'Changes the current timeline\'s frame rate and/or resolution (Timeline:SetSettings, the same call create_timeline makes at creation time) and returns the relevant settings before and after. For a vertical/square variant pass width/height directly (e.g. 1080x1920 for 9:16, 1080x1080 for 1:1, 1080x1350 for 4:5); this does not reframe existing clips, only the timeline\'s canvas. Resolve can refuse a frame rate or resolution it does not accept for the project (SetSettings returns false, not an exception). Adds a permanent, visible change to the open project: refuses unless confirm is true.',
      inputSchema: z.object({
        frame_rate: z.number().positive().max(1000).optional().describe('Frame rate, e.g. 23.976, 25, 29.97. Omit to leave it unchanged.'),
        width: z.int().min(1).max(100_000).optional().describe('Resolution width in pixels. Omit to leave it unchanged.'),
        height: z.int().min(1).max(100_000).optional().describe('Resolution height in pixels. Omit to leave it unchanged.'),
        confirm: z.boolean().default(false).describe('Must be true; set it only after the user has agreed to the change.'),
      }),
      outputSchema: z.looseObject({ timeline: z.string(), before: anyRecord.optional(), after: anyRecord.optional() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ frame_rate, width, height, confirm }) =>
      guard('set_timeline_format', async () => {
        if (frame_rate === undefined && width === undefined && height === undefined) return fail('frame_rate, width or height (at least one) must be given');
        if (!confirm) return fail('refused: changing the timeline format needs confirm=true; ask the user, then call again with confirm=true');
        const r = await runSnippet(setTimelineFormatSnippet({ frameRate: frame_rate, width, height }));
        return 'result' in r ? r.result : ok(r.data);
      }),
  );

  // 33. import_timeline_file ---------------------------------------------------------------------
  server.registerTool(
    'import_timeline_file',
    {
      title: 'Import a timeline file',
      description:
        "Imports an .otio or .fcpxml file as a new timeline (MediaPool:ImportTimelineFromFile), and reports which items came in linked to a Media Pool clip vs. missing one. Never changes the open project's settings to match the file (set_timeline_format does that, deliberately, if needed). dry_run runs the real import, builds the report, then deletes the timeline again and restores whatever timeline was current, so nothing persists — use it to check a file before committing; it needs no confirm. Without dry_run, adds a permanent, visible timeline to the open project and refuses unless confirm is true. A plain .otio can fail to import depending only on which directory it sits in (measured: byte-identical files succeed from one directory and fail from another); on that specific failure this tool automatically retries once from a self-contained .otioz bundle built on the fly (embedding the referenced media, cleaned up afterward either way), so a transient directory-dependent failure resolves itself without a second call.",
      inputSchema: z.object({
        file_path: z.string().min(1).max(4000).describe('Absolute path to the .otio or .fcpxml file ("~" is expanded).'),
        timeline_name: z.string().min(1).max(500).optional().describe('Name for the created timeline. Omit to use whatever name the file/Resolve assigns.'),
        import_source_clips: z.boolean().default(true).describe('Import clips the Media Pool does not already have (default true); false only searches existing Media Pool clips (and source_clips_path, if given) to relink.'),
        source_clips_path: z.string().min(1).max(4000).optional().describe('Absolute filesystem path to search for source clips if media is inaccessible ("~" is expanded).'),
        dry_run: z.boolean().default(false).describe('true previews the import (linked/missing report) without leaving any timeline behind; needs no confirm.'),
        confirm: z.boolean().default(false).describe('Must be true for a non-dry_run import; set it only after the user has agreed to add this timeline.'),
      }),
      outputSchema: z.looseObject({
        dry_run: z.boolean(),
        name: z.string().optional(),
        unique_id: z.string().optional(),
        became_current: z.boolean().optional(),
        file_path: z.string(),
        linked_count: z.number(),
        missing_count: z.number(),
        linked: z.array(z.string()),
        missing: z.array(z.string()),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ file_path, timeline_name, import_source_clips, source_clips_path, dry_run, confirm }) =>
      guard('import_timeline_file', async () => {
        const file = expandHome(file_path.trim(), config.home, config.platform);
        if (!path.isAbsolute(file)) return fail(`file_path must be absolute, got ${JSON.stringify(file_path)}`);
        try {
          const st = await fsp.stat(file);
          if (!st.isFile()) return fail(`${file} is not a file`);
        } catch {
          return fail(`${file} does not exist`);
        }
        let clipsPath: string | undefined;
        if (source_clips_path !== undefined) {
          clipsPath = expandHome(source_clips_path.trim(), config.home, config.platform);
          if (!path.isAbsolute(clipsPath)) return fail(`source_clips_path must be absolute, got ${JSON.stringify(source_clips_path)}`);
        }
        if (!dry_run && !confirm) return fail('refused: importing this timeline file needs confirm=true (or dry_run=true to preview without adding anything); ask the user, then call again');
        const r = await runSnippet(
          importTimelineFileSnippet(file, { timelineName: timeline_name, importSourceClips: import_source_clips, sourceClipsPath: clipsPath }, dry_run),
        );
        if (!('result' in r)) return ok({ ...r.data, linked: asList(r.data['linked']), missing: asList(r.data['missing']) });

        // Measured live (2026-12-21): ImportTimelineFromFile can return nil for a plain .otio
        // depending on its directory alone -- same bytes succeed from one directory and fail from
        // another, not fixed by retrying or waiting (see otioBundle.ts). A self-contained .otioz
        // bundle reliably imports regardless of directory, so retry once from one built on the fly,
        // only for a plain .otio input and only for this specific failure.
        const sc = r.result.structuredContent as Record<string, unknown> | undefined;
        const nilImport = typeof sc?.['error'] === 'string' && sc['error'].includes('ImportTimelineFromFile returned nil');
        if (!nilImport || path.extname(file).toLowerCase() !== '.otio') return r.result;

        let bundlePath: string | undefined;
        try {
          const built = await buildOtiozFallback(file, config.stateDir);
          bundlePath = built.bundlePath;
          // Without an explicit name, fall back to the caller's own file's name rather than the
          // generated bundle's -- otherwise a successful fallback names the timeline after an
          // internal implementation detail the caller never asked for or saw.
          const fallbackTimelineName = timeline_name ?? path.basename(file, path.extname(file));
          const r2 = await runSnippet(
            importTimelineFileSnippet(bundlePath, { timelineName: fallbackTimelineName, importSourceClips: import_source_clips, sourceClipsPath: clipsPath }, dry_run),
          );
          if ('result' in r2) return r2.result;
          return ok({ ...r2.data, file_path: file, linked: asList(r2.data['linked']), missing: asList(r2.data['missing']) });
        } catch {
          return r.result;
        } finally {
          if (bundlePath) await removeOtiozFallback(bundlePath);
        }
      }),
  );

  // 34. add_overlay -------------------------------------------------------------------------------
  server.registerTool(
    'add_overlay',
    {
      title: 'Add an overlay clip',
      description:
        `Places a Media Pool clip (a light leak, grain or film-burn overlay, found by unique_id from find_clip or list_clips) on an existing video track (MediaPool:AppendToTimeline), moves it to the requested timeline range (TimelineItem:SetStart/SetEnd) and sets its CompositeMode/Opacity (TimelineItem:SetProperties). The track must already exist (get_timeline_items reports the current video track count); this tool never adds one. Adds a permanent, visible clip, so it refuses unless confirm is true. composite_mode accepts: ${Object.keys(COMPOSITE_MODES).join(', ')}.`,
      inputSchema: z.object({
        media_unique_id: z.string().min(1).max(200).describe('MediaPoolItem unique_id of the overlay clip, from find_clip or list_clips.'),
        track_index: z.number().int().min(1).max(200).describe('Video track to place the overlay on (1-based); must already exist.'),
        start_frame: z.number().int().min(0).describe('Timeline-absolute start frame for the overlay.'),
        duration_frames: z.number().int().min(1).describe('Overlay duration in frames.'),
        composite_mode: z.enum(Object.keys(COMPOSITE_MODES) as [CompositeModeName, ...CompositeModeName[]]).default('Screen').describe('Blend mode (resolve.COMPOSITE_* constant, measured).'),
        opacity: z.number().min(0).max(100).default(100).describe('0.0 to 100.0.'),
        confirm: z.boolean().default(false).describe('Must be true: this adds a permanent, visible clip to the open project.'),
      }),
      outputSchema: z.looseObject({
        timeline: z.string(),
        track_index: z.number(),
        unique_id: z.string().optional(),
        name: z.string().optional(),
        start: z.number().optional(),
        end: z.number().optional(),
        duration: z.number().optional(),
        properties: anyRecord.optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ media_unique_id, track_index, start_frame, duration_frames, composite_mode, opacity, confirm }) =>
      guard('add_overlay', async () => {
        if (!confirm) return fail('refused: adding this overlay needs confirm=true; ask the user, then call again');
        const r = await runSnippet(
          addOverlaySnippet(media_unique_id, track_index, start_frame, duration_frames, COMPOSITE_MODES[composite_mode], opacity),
        );
        return 'result' in r ? r.result : ok(r.data);
      }),
  );

  // 35. set_cinematic_crop ------------------------------------------------------------------------
  server.registerTool(
    'set_cinematic_crop',
    {
      title: 'Apply a cinematic crop ratio',
      description:
        "Narrows the current timeline to a cinematic ratio, computed from the timeline's own width. mode \"bars\" calls Timeline:SetOutputBlanking (letterbox bars at render/delivery; the API call and its read-back are measured, a rendered file's actual pixels were not inspected). mode \"native\" shrinks the timeline's own resolution (Timeline:SetSettings, like set_timeline_format) and sets every video-track item's Scaling to Crop (resolve.SCALE_CROP) so clips fill the narrower frame instead of letterboxing; items_failed lists any item that refused (e.g. a generator). Refuses with an error, no change made, when the ratio would not narrow the timeline. Adds or changes permanent, visible project state, so it refuses unless confirm is true.",
      inputSchema: z.object({
        ratio: z.enum(['2.39', '2.35', '2.00', '1.85']).describe('Target cinematic aspect ratio.'),
        mode: z.enum(['bars', 'native']).describe('"bars": letterbox via Timeline:SetOutputBlanking. "native": shrink the timeline resolution and crop-scale every video clip.'),
        confirm: z.boolean().default(false).describe('Must be true: this changes permanent, visible project state.'),
      }),
      outputSchema: z.looseObject({
        mode: z.string(),
        ratio: z.number(),
        timeline: z.string(),
        width: z.number().optional(),
        height: z.number().optional(),
        target_height: z.number().optional(),
        before: anyRecord.optional(),
        after: anyRecord.optional(),
        blanking_top: z.number().optional(),
        blanking_bottom: z.number().optional(),
        items_updated: z.array(z.string()).optional(),
        items_failed: z.array(z.string()).optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ ratio, mode, confirm }) =>
      guard('set_cinematic_crop', async () => {
        if (!confirm) return fail('refused: changing the cinematic crop needs confirm=true; ask the user, then call again');
        const r = await runSnippet(setCinematicCropSnippet(Number(ratio), mode));
        if ('result' in r) return r.result;
        if (mode === 'native') {
          return ok({ ...r.data, items_updated: asList(r.data['items_updated']), items_failed: asList(r.data['items_failed']) });
        }
        return ok(r.data);
      }),
  );


  // 49. make_vertical_variant ---------------------------------------------------------------------
  server.registerTool(
    'make_vertical_variant',
    {
      title: 'Build a vertical variant of the current timeline',
      description:
        "Builds a vertical (portrait) variant of the current timeline without touching it: duplicates it (Timeline:DuplicateTimeline, new_name), resizes the duplicate to width x height (default 1080x1920) with timelineInputResMismatchBehavior='scaleToCrop', then sets Scaling=Crop on every video-track item of the duplicate so each clip fills the new frame by a centered crop instead of letterboxing. Timeline:SmartReframe() (Resolve's native subject-tracking reframe) was measured live on this Free-edition install to be a clean, consistent refusal, matching TimelineItem:AddTransition's pattern: it returns false every time, Project:GetSmartReframeStatus().JobStatus stays 'Inactive', and every Transform property is left untouched, on both a nested-timeline clip and a still image (resolve:IsStudio() confirms this install is Free) — so this tool skips calling it. DuplicateTimeline gives every item a brand-new unique_id, never the source timeline's own ids: use the returned items list with set_clip_properties to fine-tune any clip's Pan/Tilt/Zoom for real per-clip reframing (by hand, or from a future computed reframe plan) on top of the default centered crop. Adds a permanent, visible timeline to the open project: refuses unless confirm is true.",
      inputSchema: z.object({
        new_name: z.string().min(1).max(500).describe('Name for the new vertical timeline, e.g. "Montage v1 vertical".'),
        width: z.int().min(1).max(100_000).default(1080).describe('Target resolution width in pixels.'),
        height: z.int().min(1).max(100_000).default(1920).describe('Target resolution height in pixels.'),
        confirm: z.boolean().default(false).describe('Must be true; set it only after the user has agreed to add this timeline.'),
      }),
      outputSchema: z.looseObject({
        source: z.string(),
        name: z.string().optional(),
        unique_id: z.string().optional(),
        width: z.number().optional(),
        height: z.number().optional(),
        before: anyRecord.optional(),
        after: anyRecord.optional(),
        items: z.array(z.looseObject({ track_index: z.number(), unique_id: z.string(), name: z.string(), start: z.number(), end: z.number() })).optional(),
        items_failed: z.array(z.string()).optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ new_name, width, height, confirm }) =>
      guard('make_vertical_variant', async () => {
        if (!confirm) return fail(`refused: building a vertical variant named ${JSON.stringify(new_name)} needs confirm=true; ask the user, then call again with confirm=true`, { requested_name: new_name });
        const r = await runSnippet(makeVerticalVariantSnippet(new_name, width, height));
        if ('result' in r) return r.result;
        return ok({ ...r.data, items: asList(r.data['items']), items_failed: asList(r.data['items_failed']) });
      }),
  );

  registerColorTools(server, { config, guard, runSnippet });
  registerTitleTools(server, { guard, runSnippet });
  registerBookendTools(server, { guard, runSnippet });
  registerFusionTemplateTools(server, { config, guard, runSnippet });
  registerEndCardTools(server, { guard, runSnippet });

  return server;
}
