// Phase 6 (apply_fusion_template), a new tool domain from the start (lua/fusionTemplate.ts explains
// why it is not folded into serverTitles.ts). registerFusionTemplateTools is called once from
// createServer with the already-built guard()/runSnippet() closures and the resolved config.
import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { Config } from './config.js';
import { expandHome } from './config.js';
import { applyFusionTemplateSnippet } from './lua.js';
import type { Envelope } from './channel.js';
import { fail, ok, type ToolResult } from './serverSupport.js';

export type FusionTemplateToolName = 'apply_fusion_template';

export interface FusionTemplateToolDeps {
  config: Config;
  guard: (tool: FusionTemplateToolName, fn: () => Promise<ToolResult>) => Promise<ToolResult>;
  runSnippet: (code: string, timeoutMs?: number) => Promise<{ data: Record<string, unknown>; env: Envelope } | { result: ToolResult }>;
}

export function registerFusionTemplateTools(server: McpServer, deps: FusionTemplateToolDeps): void {
  const { config, guard, runSnippet } = deps;

  // 47. apply_fusion_template -----------------------------------------------------------------
  server.registerTool(
    'apply_fusion_template',
    {
      title: 'Apply an external Fusion composition to a clip',
      description:
        'Imports a .comp file (TimelineItem:ImportFusionComp) onto one timeline item, found by unique_id across every video, audio and subtitle track. Measured live: the import activates immediately, no separate activation call is needed; calling it again on the same item replaces its one existing composition rather than piling up a second (unmeasured on an item that already carries two or more). Whether the result composites over the clip\'s own footage or fully REPLACES its visible output depends entirely on how comp_path was authored, and this tool cannot tell which from the path alone: a self-contained composition with no MediaIn node (the kind add_title/add_lower_third build) fully replaces the render, confirmed live; a .comp authored from a clip\'s own Fusion page (pre-wired MediaIn-to-MediaOut) would be expected to composite as an overlay instead, but that case is unmeasured here. Test on a throwaway clip first. Requires confirm=true: it changes a clip\'s visible render.',
      inputSchema: z.object({
        unique_id: z.string().min(1).max(200).describe('TimelineItem unique_id, from get_timeline_items.'),
        comp_path: z.string().min(1).max(4000).describe('Absolute path to a .comp Fusion composition file. "~" is expanded.'),
        confirm: z.boolean().default(false).describe('Must be true: this changes the clip\'s visible render, possibly replacing it entirely.'),
      }),
      outputSchema: z.looseObject({
        timeline: z.string(),
        unique_id: z.string(),
        comp_path: z.string(),
        comp_count: z.number(),
        comp_names: z.array(z.string()),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ unique_id, comp_path, confirm }) =>
      guard('apply_fusion_template', async () => {
        if (!confirm) return fail('refused: applying a Fusion template needs confirm=true; ask the user, then call again');
        const file = expandHome(comp_path.trim(), config.home, config.platform);
        const r = await runSnippet(applyFusionTemplateSnippet(unique_id, file));
        if ('result' in r) return r.result;
        return ok({ ...r.data, comp_names: Array.isArray(r.data['comp_names']) ? r.data['comp_names'] : [] });
      }),
  );
}
