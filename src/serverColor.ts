// Phase 5 color-grading tools (list_luts, apply_lut, apply_cdl, apply_look, copy_grade,
// manage_grade_versions, reset_grades), split out of server.ts to keep that file under its
// self-imposed line cap (CLAUDE.md). registerColorTools is called once from createServer with the
// pieces it needs: the already-built guard()/runSnippet() closures and the resolved config.
import * as path from 'node:path';
import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { Config } from './config.js';
import { expandHome } from './config.js';
import {
  applyCdlSnippet,
  applyLookSnippet,
  applyLutSnippet,
  copyGradeSnippet,
  type GradeVersionAction,
  KEYFRAME_MODES,
  type KeyframeModeName,
  manageGradeVersionsSnippet,
  resetGradesSnippet,
} from './lua.js';
import type { Envelope } from './channel.js';
import { anyRecord, asList, dirExists, fail, offsetSchema, ok, type ToolResult, walkLutDir } from './serverSupport.js';

export type ColorToolName = 'list_luts' | 'apply_lut' | 'apply_cdl' | 'apply_look' | 'copy_grade' | 'manage_grade_versions' | 'reset_grades';

export interface ColorToolDeps {
  config: Config;
  guard: (tool: ColorToolName, fn: () => Promise<ToolResult>) => Promise<ToolResult>;
  runSnippet: (code: string, timeoutMs?: number) => Promise<{ data: Record<string, unknown>; env: Envelope } | { result: ToolResult }>;
}

export function registerColorTools(server: McpServer, deps: ColorToolDeps): void {
  const { config, guard, runSnippet } = deps;

  // 36. list_luts -----------------------------------------------------------------------------
  server.registerTool(
    'list_luts',
    {
      title: 'List available LUTs',
      description:
        "Lists .cube/.ilut/.olut/.dat files found by walking Resolve's system LUT folder and the per-user LUT folder on disk, paginated with offset and limit; there is no scripting call that lists them. Each entry reports which folder it came from and its absolute path, usable as-is for apply_lut's lut_path. Read-only. The per-user folder commonly does not exist until a LUT has been copied there; that is reported as user_dir_exists:false, not an error. query filters by a case-insensitive substring of the file name, useful to check a specific LUT (e.g. an N-Log LUT) is present before calling apply_lut.",
      inputSchema: z.object({
        query: z.string().max(200).optional().describe('Case-insensitive substring to filter file names by.'),
        offset: offsetSchema,
        limit: z.int().min(1).max(200).default(50).describe('Maximum LUTs to return, 1..200.'),
      }),
      outputSchema: z.looseObject({
        system_dir: z.string(),
        system_dir_exists: z.boolean(),
        user_dir: z.string(),
        user_dir_exists: z.boolean(),
        total: z.number(),
        offset: z.number(),
        limit: z.number(),
        truncated: z.boolean(),
        luts: z.array(z.object({ source: z.enum(['system', 'user']), path: z.string(), name: z.string() })),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ query, offset, limit }) =>
      guard('list_luts', async () => {
        const [systemExists, userExists] = await Promise.all([dirExists(config.systemLutDir), dirExists(config.userLutDir)]);
        const [systemFiles, userFiles] = await Promise.all([
          systemExists ? walkLutDir(config.systemLutDir) : Promise.resolve([]),
          userExists ? walkLutDir(config.userLutDir) : Promise.resolve([]),
        ]);
        let all = [
          ...systemFiles.map((p) => ({ source: 'system' as const, path: p, name: path.basename(p) })),
          ...userFiles.map((p) => ({ source: 'user' as const, path: p, name: path.basename(p) })),
        ];
        if (query) {
          const q = query.toLowerCase();
          all = all.filter((f) => f.name.toLowerCase().includes(q));
        }
        all.sort((a, b) => a.name.localeCompare(b.name));
        const total = all.length;
        const page = all.slice(offset, offset + limit);
        return ok({
          system_dir: config.systemLutDir,
          system_dir_exists: systemExists,
          user_dir: config.userLutDir,
          user_dir_exists: userExists,
          total,
          offset,
          limit,
          truncated: offset + page.length < total,
          luts: page,
        });
      }),
  );

  // 37. apply_lut -------------------------------------------------------------------------------
  server.registerTool(
    'apply_lut',
    {
      title: 'Apply a LUT to a grading node',
      description:
        "Sets a LUT on one grading node (Graph:SetLUT) for one or more timeline items, found by unique_id (from get_timeline_items) across every video, audio and subtitle track. node_index must be within the item's existing node count (GetNumNodes); an empty lut_path clears that node's LUT. Does not check whether a clip is N-Log, log or 10-bit before applying a technical LUT: judge compatibility yourself (e.g. from the file name list_luts returns). Not gated by confirm: a LUT overwrites the same node slot and is reversible by applying another (or an empty path). Reports per-item changed/failed lists rather than failing the whole batch on one bad id.",
      inputSchema: z.object({
        unique_ids: z.array(z.string().min(1).max(200)).min(1).max(200).describe('TimelineItem unique_id values to apply the LUT to, from get_timeline_items.'),
        node_index: z.int().min(1).describe('1-based grading node index; must not exceed the item\'s current node count.'),
        lut_path: z.string().max(4000).describe('Absolute path to a .cube/.ilut/.olut/.dat file, from list_luts; "" clears the node\'s LUT. "~" is expanded.'),
      }),
      outputSchema: z.looseObject({
        timeline: z.string(),
        node_index: z.number(),
        lut_path: z.string(),
        changed: z.array(z.string()),
        failed: z.array(anyRecord),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ unique_ids, node_index, lut_path }) =>
      guard('apply_lut', async () => {
        const path_ = lut_path.trim() === '' ? '' : expandHome(lut_path.trim(), config.home, config.platform);
        const r = await runSnippet(applyLutSnippet(unique_ids, node_index, path_));
        if ('result' in r) return r.result;
        return ok({ ...r.data, changed: asList(r.data['changed']), failed: asList(r.data['failed']) });
      }),
  );

  // 38. apply_cdl -------------------------------------------------------------------------------
  server.registerTool(
    'apply_cdl',
    {
      title: 'Apply a CDL correction to a grading node',
      description:
        'Sets an ASC CDL correction on one grading node (TimelineItem:SetCDL: slope/offset/power per channel, plus saturation) for one or more timeline items, found by unique_id (from get_timeline_items) across every video, audio and subtitle track. Not gated by confirm: a CDL overwrites the same node slot and is reversible by applying another (the CDL identity is slope 1/1/1, offset 0/0/0, power 1/1/1, saturation 1). Reports per-item changed/failed lists rather than failing the whole batch on one bad id.',
      inputSchema: z.object({
        unique_ids: z.array(z.string().min(1).max(200)).min(1).max(200).describe('TimelineItem unique_id values to apply the CDL to, from get_timeline_items.'),
        node_index: z.int().min(1).describe('1-based grading node index (SetCDL documents no bound; an out-of-range value is trusted to the API\'s own bool).'),
        slope: z.tuple([z.number(), z.number(), z.number()]).default([1, 1, 1]).describe('RGB slope (gain); CDL identity is 1.0 each.'),
        offset: z.tuple([z.number(), z.number(), z.number()]).default([0, 0, 0]).describe('RGB offset (lift); CDL identity is 0.0 each.'),
        power: z.tuple([z.number(), z.number(), z.number()]).default([1, 1, 1]).describe('RGB power (gamma); CDL identity is 1.0 each.'),
        saturation: z.number().default(1).describe('CDL identity is 1.0.'),
      }),
      outputSchema: z.looseObject({
        timeline: z.string(),
        node_index: z.number(),
        slope: z.string(),
        offset: z.string(),
        power: z.string(),
        saturation: z.number(),
        changed: z.array(z.string()),
        failed: z.array(anyRecord),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ unique_ids, node_index, slope, offset, power, saturation }) =>
      guard('apply_cdl', async () => {
        const r = await runSnippet(applyCdlSnippet(unique_ids, node_index, slope, offset, power, saturation));
        if ('result' in r) return r.result;
        return ok({ ...r.data, changed: asList(r.data['changed']), failed: asList(r.data['failed']) });
      }),
  );

  // 39. apply_look ------------------------------------------------------------------------------
  server.registerTool(
    'apply_look',
    {
      title: 'Apply a DRX grade look',
      description:
        "Applies a saved grade look from a .drx file (Graph:ApplyGradeFromDRX) to one or more timeline items, found by unique_id (from get_timeline_items) across every video, audio and subtitle track. grade_mode is a plain literal, not a resolve.* constant: \"none\" applies with no keyframes, \"source_timecode\" aligns keyframes to source timecode, \"start_frames\" aligns them to start frames. keyframe_mode accepts: " +
        Object.keys(KEYFRAME_MODES).join(', ') +
        ' (resolve.KEYFRAME_MODE_* constant, measured). Not gated by confirm: a look overwrites the grade and is reversible by applying another look or reset_grades. Reports per-item changed/failed lists rather than failing the whole batch on one bad id.',
      inputSchema: z.object({
        unique_ids: z.array(z.string().min(1).max(200)).min(1).max(200).describe('TimelineItem unique_id values to apply the look to, from get_timeline_items.'),
        drx_path: z.string().min(1).max(4000).describe('Absolute path to a .drx grade file. "~" is expanded.'),
        grade_mode: z.enum(['none', 'source_timecode', 'start_frames']).default('none').describe('Keyframe alignment for the applied grade (a plain literal, not a resolve.* constant).'),
        apply_to_all_layers: z.boolean().default(false).describe('Apply to every layer of the clip, not just the current one.'),
        keyframe_mode: z.enum(Object.keys(KEYFRAME_MODES) as [KeyframeModeName, ...KeyframeModeName[]]).default('ALL').describe('Which keyframes to apply (resolve.KEYFRAME_MODE_* constant, measured).'),
      }),
      outputSchema: z.looseObject({
        timeline: z.string(),
        drx_path: z.string(),
        changed: z.array(z.string()),
        failed: z.array(anyRecord),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ unique_ids, drx_path, grade_mode, apply_to_all_layers, keyframe_mode }) =>
      guard('apply_look', async () => {
        const file = expandHome(drx_path.trim(), config.home, config.platform);
        const gradeMode = grade_mode === 'none' ? 0 : grade_mode === 'source_timecode' ? 1 : 2;
        const r = await runSnippet(applyLookSnippet(unique_ids, file, gradeMode, apply_to_all_layers, KEYFRAME_MODES[keyframe_mode]));
        if ('result' in r) return r.result;
        return ok({ ...r.data, changed: asList(r.data['changed']), failed: asList(r.data['failed']) });
      }),
  );

  // 40. copy_grade ------------------------------------------------------------------------------
  server.registerTool(
    'copy_grade',
    {
      title: 'Copy a grade to other clips',
      description:
        'Copies the full node graph from one reference timeline item to one or more target items (TimelineItem:CopyGrades), all found by unique_id (from get_timeline_items) across every video, audio and subtitle track. CopyGrades gives one bool for the whole batch, never a per-target result, so this reports ok/error for the call as a whole rather than a changed/failed list. Not gated by confirm: the copy overwrites the targets\' grades and is reversible by copying again or calling reset_grades.',
      inputSchema: z.object({
        source_unique_id: z.string().min(1).max(200).describe('TimelineItem unique_id of the reference grade, from get_timeline_items.'),
        target_unique_ids: z.array(z.string().min(1).max(200)).min(1).max(200).describe('TimelineItem unique_id values to copy the grade onto.'),
      }),
      outputSchema: z.looseObject({
        timeline: z.string(),
        source_unique_id: z.string(),
        target_unique_ids: z.array(z.string()),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ source_unique_id, target_unique_ids }) =>
      guard('copy_grade', async () => {
        const r = await runSnippet(copyGradeSnippet(source_unique_id, target_unique_ids));
        return 'result' in r ? r.result : ok(r.data);
      }),
  );

  // 41. manage_grade_versions ---------------------------------------------------------------------
  server.registerTool(
    'manage_grade_versions',
    {
      title: 'Manage grade versions',
      description:
        'Lists, adds, loads, deletes or renames a local or remote grade version of one timeline item (TimelineItem:GetVersionNameList/AddVersion/LoadVersionByName/DeleteVersionByName/RenameVersionByName), found by unique_id from get_timeline_items. Every response includes the current version list. AddVersion does not enforce unique names: two versions can share a name, and the one that then loads or deletes is whichever Resolve picks. DeleteVersionByName is measured to fail (false) on the currently active/loaded version; load a different version first, then delete. Not gated by confirm: versions are Resolve\'s own compare-and-revert mechanism.',
      inputSchema: z.object({
        unique_id: z.string().min(1).max(200).describe('TimelineItem unique_id to manage versions on, from get_timeline_items.'),
        action: z.enum(['list', 'add', 'load', 'delete', 'rename']).describe('"list" needs no other field. "add"/"load"/"delete" need version_name. "rename" needs version_name and new_name.'),
        version_type: z.enum(['local', 'remote']).default('local').describe('Which version list to act on.'),
        version_name: z.string().max(200).optional().describe('Version name; required for every action except "list".'),
        new_name: z.string().max(200).optional().describe('New name; required for "rename" only.'),
      }),
      outputSchema: z.looseObject({
        timeline: z.string(),
        unique_id: z.string(),
        action: z.string(),
        version_name: z.string().optional(),
        new_name: z.string().optional(),
        versions: z.array(z.string()),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ unique_id, action, version_type, version_name, new_name }) =>
      guard('manage_grade_versions', async () => {
        if (action !== 'list' && !version_name) return fail(`version_name is required for action ${JSON.stringify(action)}`);
        if (action === 'rename' && !new_name) return fail('new_name is required for action "rename"');
        const r = await runSnippet(
          manageGradeVersionsSnippet(unique_id, action as GradeVersionAction, version_type === 'remote' ? 1 : 0, version_name, new_name),
        );
        if ('result' in r) return r.result;
        return ok({ ...r.data, versions: asList(r.data['versions']) });
      }),
  );

  // 42. reset_grades ----------------------------------------------------------------------------
  server.registerTool(
    'reset_grades',
    {
      title: 'Reset grades to identity',
      description:
        'Resets every node of one or more timeline items back to identity (Graph:ResetAllGrades), found by unique_id (from get_timeline_items) across every video, audio and subtitle track. Unlike a LUT, CDL or look, which overwrite the same slot and are reversible by applying something else, this wipes the grade with no equivalent undo call, so it requires confirm=true. Reports per-item changed/failed lists rather than failing the whole batch on one bad id.',
      inputSchema: z.object({
        unique_ids: z.array(z.string().min(1).max(200)).min(1).max(200).describe('TimelineItem unique_id values to reset, from get_timeline_items.'),
        confirm: z.boolean().default(false).describe('Must be true: this wipes every node\'s grade with no undo call.'),
      }),
      outputSchema: z.looseObject({
        timeline: z.string(),
        changed: z.array(z.string()),
        failed: z.array(anyRecord),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ unique_ids, confirm }) =>
      guard('reset_grades', async () => {
        if (!confirm) return fail('refused: resetting these grades needs confirm=true; ask the user, then call again');
        const r = await runSnippet(resetGradesSnippet(unique_ids));
        if ('result' in r) return r.result;
        return ok({ ...r.data, changed: asList(r.data['changed']), failed: asList(r.data['failed']) });
      }),
  );
}
