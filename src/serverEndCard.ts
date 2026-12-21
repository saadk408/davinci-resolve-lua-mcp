// Phase 6 (add_end_card), a new tool domain from the start (lua/endCard.ts explains why it is not
// folded into serverTitles.ts). registerEndCardTools is called once from createServer with the
// already-built guard()/runSnippet() closures.
import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { addEndCardSnippet } from './lua.js';
import type { Envelope } from './channel.js';
import { fail, ok, type ToolResult } from './serverSupport.js';

export type EndCardToolName = 'add_end_card';

export interface EndCardToolDeps {
  guard: (tool: EndCardToolName, fn: () => Promise<ToolResult>) => Promise<ToolResult>;
  runSnippet: (code: string, timeoutMs?: number) => Promise<{ data: Record<string, unknown>; env: Envelope } | { result: ToolResult }>;
}

export function registerEndCardTools(server: McpServer, deps: EndCardToolDeps): void {
  const { guard, runSnippet } = deps;

  // 48. add_end_card ------------------------------------------------------------------------------
  server.registerTool(
    'add_end_card',
    {
      title: 'Add an end card',
      description:
        'Builds a Fusion title ("Text+" or "Scroll") on a throwaway scratch timeline the way add_lower_third does, sizes it to duration_frames before wrapping it into a reusable Media Pool item with Timeline:CreateCompoundClip, then places it with a plain MediaPool:AppendToTimeline on a video track that must already exist. Unlike add_logo/add_lower_third, there is no start_frame/omit-for-whole-timeline option: duration_frames is required, and the plain append lands after whatever already exists on that track, with no risk of overwriting existing content the way an explicit SetStart/SetEnd range would. x_pct/y_pct position the text via the TextPlus tool\'s "Center" input (0,0 = bottom-left of frame, 100,100 = top-right; left-justified text is left-anchored there, not centred). Text/font/colour/size get set before compounding: a placed end card cannot be re-texted afterward, only removed and rebuilt. Requires confirm=true: it adds a visible, permanent clip.',
      inputSchema: z.object({
        text: z.string().min(1).max(2000).describe('Text for the title\'s TextPlus tool (StyledText); multi-line via embedded \\n.'),
        track_index: z.int().min(1).max(500).describe('1-based video track; must already exist (check get_timeline_items\' video_tracks count), never created here.'),
        duration_frames: z.int().min(1).max(1_000_000_000).describe('Length of the end card in frames; required (no "whole timeline" default, unlike add_logo/add_lower_third).'),
        style: z.enum(['Text+', 'Scroll']).default('Text+').describe('Fusion title name accepted by InsertFusionTitleIntoTimeline on this build; "Text" is not offered (see add_title).'),
        x_pct: z.number().min(0).max(100).default(50).describe('Horizontal text anchor, 0=left edge, 100=right edge (TextPlus "Center" input; see description for its left-justified-anchor caveat).'),
        y_pct: z.number().min(0).max(100).default(50).describe('Vertical text anchor, 0=bottom edge, 100=top edge (TextPlus "Center" input).'),
        opacity: z.number().min(0).max(100).default(100),
        font: z.string().min(1).max(200).optional().describe('Font name for the TextPlus tool; an unknown name is silently ignored by Fusion, not reported as an error.'),
        color: z.object({ r: z.number().min(0).max(1), g: z.number().min(0).max(1), b: z.number().min(0).max(1) }).optional().describe('RGB text colour, each channel 0..1.'),
        size: z.number().positive().max(10).optional().describe('TextPlus "Size" input (a normalised float; Resolve\'s own default is 0.1).'),
        confirm: z.boolean().default(false).describe('Must be true: this adds a visible, permanent clip to the timeline.'),
      }),
      outputSchema: z.looseObject({
        timeline: z.string(),
        track_index: z.number(),
        unique_id: z.string(),
        name: z.string(),
        media_unique_id: z.string(),
        start: z.number(),
        end: z.number(),
        duration: z.number(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ text, track_index, duration_frames, style, x_pct, y_pct, opacity, font, color, size, confirm }) =>
      guard('add_end_card', async () => {
        if (!confirm) return fail('refused: adding this end card needs confirm=true; ask the user, then call again');
        const r = await runSnippet(addEndCardSnippet(text, style, track_index, x_pct, y_pct, opacity, duration_frames, { font, color, size }));
        return 'result' in r ? r.result : ok(r.data);
      }),
  );
}
