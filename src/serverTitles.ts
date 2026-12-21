// Phase 6 (Fusion titles), split out of server.ts from the start (the Phase 5 color-grading split
// established the pattern: a new tool domain gets its own lua/*.ts + server*.ts pair rather than
// growing lua.ts/server.ts past their caps). registerTitleTools is called once from createServer
// with the already-built guard()/runSnippet() closures.
import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { addLogoSnippet, addLowerThirdSnippet, addTitleSnippet, type LogoCorner } from './lua.js';
import type { Envelope } from './channel.js';
import { anyRecord, fail, ok, type ToolResult } from './serverSupport.js';

const LOGO_CORNERS = ['top-left', 'top-right', 'bottom-left', 'bottom-right', 'center'] as const satisfies readonly LogoCorner[];

export type TitleToolName = 'add_title' | 'add_logo' | 'add_lower_third';

export interface TitleToolDeps {
  guard: (tool: TitleToolName, fn: () => Promise<ToolResult>) => Promise<ToolResult>;
  runSnippet: (code: string, timeoutMs?: number) => Promise<{ data: Record<string, unknown>; env: Envelope } | { result: ToolResult }>;
}

export function registerTitleTools(server: McpServer, deps: TitleToolDeps): void {
  const { guard, runSnippet } = deps;

  // 43. add_title -------------------------------------------------------------------------------
  server.registerTool(
    'add_title',
    {
      title: 'Insert a Fusion title',
      description:
        'Inserts a Fusion title (Timeline:InsertFusionTitleIntoTimeline) at an exact timecode and sets its text, and optionally its font, RGB colour and size, on the title composition\'s TextPlus tool. Measured: this is a ripple INSERT, landing on video track 1 no matter how many video tracks exist (there is no API to target another track): any clip spanning timecode is split in two and everything from that point on is pushed later by the title\'s duration. There is no non-destructive overlay placement available from this .pyi. Of the accepted style names, only "Text+" and "Scroll" are offered: "Text" builds a Text3D group with no plain text input to set; "Scroll" contains two text lines and only the first is set. duration_s, when given, trims the item\'s end to that length using the current timeline\'s own frame rate; omitted, it keeps Resolve\'s own default title duration. Requires confirm=true: it reorders every clip after timecode on video track 1.',
      inputSchema: z.object({
        text: z.string().min(1).max(2000).describe('Text for the title\'s TextPlus tool (StyledText).'),
        timecode: z.string().min(8).max(32).describe('Timeline timecode (e.g. "01:00:10:00") to insert at; must be within the timeline\'s range.'),
        style: z.enum(['Text+', 'Scroll']).default('Text+').describe('Fusion title name accepted by InsertFusionTitleIntoTimeline on this build; "Text" is not offered (see description).'),
        duration_s: z.number().positive().max(3600).optional().describe('Trims the inserted item to this many seconds; omitted keeps Resolve\'s own default title duration.'),
        font: z.string().min(1).max(200).optional().describe('Font name for the TextPlus tool; an unknown name is silently ignored by Fusion, not reported as an error.'),
        color: z.object({ r: z.number().min(0).max(1), g: z.number().min(0).max(1), b: z.number().min(0).max(1) }).optional().describe('RGB text colour, each channel 0..1.'),
        size: z.number().positive().max(10).optional().describe('TextPlus "Size" input (a normalised float; Resolve\'s own default is 0.1).'),
        confirm: z.boolean().default(false).describe('Must be true: this ripple-inserts into video track 1 at timecode, splitting and shifting whatever is there.'),
      }),
      outputSchema: z.looseObject({
        timeline: z.string(),
        unique_id: z.string(),
        name: z.string(),
        style: z.string(),
        start: z.number(),
        end: z.number(),
        duration: z.number(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ text, timecode, style, duration_s, font, color, size, confirm }) =>
      guard('add_title', async () => {
        if (!confirm) return fail('refused: inserting this title needs confirm=true (it ripple-inserts into video track 1 at timecode); ask the user, then call again');
        const r = await runSnippet(addTitleSnippet(style, text, timecode, { durationSeconds: duration_s, font, color, size }));
        return 'result' in r ? r.result : ok(r.data);
      }),
  );

  // 44. add_logo --------------------------------------------------------------------------------
  server.registerTool(
    'add_logo',
    {
      title: 'Place a logo or watermark',
      description:
        'Places a Media Pool image (AppendToTimeline, like add_overlay) on a video track that must already exist, sized and positioned by corner/margin/width_pct, and forced to Scaling=Fit so the math holds. Measured: the placement math scales the image\'s FULL native canvas (not its visible content; Resolve does not know about transparent padding baked into a PNG), so a logo with a lot of built-in padding renders smaller than width_pct and corner/margin_pct suggest, measured to the asset\'s own edge. Pan is pixels right of centre, Tilt is pixels up from centre (the .pyi documents only the pixel-magnitude range, not the sign; this was confirmed by rendering a still and reading it back). Omitting start_frame/duration_frames spans the whole current timeline, and the SetStart/SetEnd that places it there overwrites everything already on that track (measured: this destroyed three unrelated test clips on the same track in testing) — safe only on an empty track; give an explicit range on any track with existing content. Requires confirm=true: it adds a visible, permanent clip, like add_overlay.',
      inputSchema: z.object({
        media_unique_id: z.string().min(1).max(200).describe('Media Pool item unique_id (an image), from import_media.'),
        track_index: z.int().min(1).max(500).describe('1-based video track; must already exist (check get_timeline_items\' video_tracks count), never created here.'),
        corner: z.enum(LOGO_CORNERS).default('bottom-right').describe('Where to anchor the image, measured from its own native canvas edge, not its visible content.'),
        margin_pct: z.number().min(0).max(50).default(4).describe('Margin from the frame edge to the asset edge, as a percent of timeline width/height; ignored for "center".'),
        width_pct: z.number().positive().max(100).default(10).describe('Target width of the asset\'s native canvas as a percent of the timeline width (not its visible content, see description).'),
        opacity: z.number().min(0).max(100).default(100),
        start_frame: z.int().min(0).max(1_000_000_000).optional().describe('Absolute timeline frame to start at; requires duration_frames too. Omit both for the whole current timeline.'),
        duration_frames: z.int().min(1).max(1_000_000_000).optional().describe('Length in frames; requires start_frame too. Omit both for the whole current timeline.'),
        confirm: z.boolean().default(false).describe('Must be true: this adds a visible, permanent clip to the timeline.'),
      }),
      outputSchema: z.looseObject({
        timeline: z.string(),
        track_index: z.number(),
        unique_id: z.string(),
        name: z.string(),
        start: z.number(),
        end: z.number(),
        duration: z.number(),
        zoom: z.number(),
        pan: z.number(),
        tilt: z.number(),
        rendered_width: z.number(),
        rendered_height: z.number(),
        properties: anyRecord,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ media_unique_id, track_index, corner, margin_pct, width_pct, opacity, start_frame, duration_frames, confirm }) =>
      guard('add_logo', async () => {
        if (!confirm) return fail('refused: placing this logo needs confirm=true; ask the user, then call again');
        if ((start_frame === undefined) !== (duration_frames === undefined)) {
          return fail('start_frame and duration_frames must be given together, or both omitted for the whole current timeline');
        }
        const range = start_frame !== undefined && duration_frames !== undefined ? { startFrame: start_frame, durationFrames: duration_frames } : undefined;
        const r = await runSnippet(addLogoSnippet(media_unique_id, track_index, corner, margin_pct, width_pct, opacity, range));
        return 'result' in r ? r.result : ok(r.data);
      }),
  );

  // 45. add_lower_third ---------------------------------------------------------------------------
  server.registerTool(
    'add_lower_third',
    {
      title: 'Add a lower-third text overlay',
      description:
        'Builds a Fusion title ("Text+" or "Scroll") on a throwaway scratch timeline, wraps it into a reusable Media Pool item with Timeline:CreateCompoundClip, then places that non-destructively on a video track that must already exist (AppendToTimeline, like add_overlay/add_logo) — unlike add_title, this never ripple-inserts and never has to land on track 1. Measured: the compound clip composites with real alpha transparency over whatever is on a lower track. x_pct/y_pct position the text via the TextPlus tool\'s "Center" input (0,0 = bottom-left of frame, 100,100 = top-right); because the default horizontal justification is left-aligned, Center is the text\'s left-anchored position, not its visual centre, so tune x_pct empirically for different text lengths. Text/font/colour/size must be set before compounding: a placed lower third cannot be re-texted afterward, only removed and rebuilt. Omitting start_frame/duration_frames spans the whole current timeline, and the SetStart/SetEnd that places it there overwrites everything already on that track (same as add_logo) — give an explicit range on any track with existing content. Requires confirm=true: it adds a visible, permanent clip.',
      inputSchema: z.object({
        text: z.string().min(1).max(2000).describe('Text for the title\'s TextPlus tool (StyledText).'),
        track_index: z.int().min(1).max(500).describe('1-based video track; must already exist (check get_timeline_items\' video_tracks count), never created here.'),
        style: z.enum(['Text+', 'Scroll']).default('Text+').describe('Fusion title name accepted by InsertFusionTitleIntoTimeline on this build; "Text" is not offered (see add_title).'),
        x_pct: z.number().min(0).max(100).default(50).describe('Horizontal text anchor, 0=left edge, 100=right edge (TextPlus "Center" input; see description for its left-justified-anchor caveat).'),
        y_pct: z.number().min(0).max(100).default(15).describe('Vertical text anchor, 0=bottom edge, 100=top edge (TextPlus "Center" input).'),
        opacity: z.number().min(0).max(100).default(100),
        font: z.string().min(1).max(200).optional().describe('Font name for the TextPlus tool; an unknown name is silently ignored by Fusion, not reported as an error.'),
        color: z.object({ r: z.number().min(0).max(1), g: z.number().min(0).max(1), b: z.number().min(0).max(1) }).optional().describe('RGB text colour, each channel 0..1.'),
        size: z.number().positive().max(10).optional().describe('TextPlus "Size" input (a normalised float; Resolve\'s own default is 0.1).'),
        start_frame: z.int().min(0).max(1_000_000_000).optional().describe('Absolute timeline frame to start at; requires duration_frames too. Omit both for the whole current timeline.'),
        duration_frames: z.int().min(1).max(1_000_000_000).optional().describe('Length in frames; requires start_frame too. Omit both for the whole current timeline.'),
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
    async ({ text, track_index, style, x_pct, y_pct, opacity, font, color, size, start_frame, duration_frames, confirm }) =>
      guard('add_lower_third', async () => {
        if (!confirm) return fail('refused: adding this lower third needs confirm=true; ask the user, then call again');
        if ((start_frame === undefined) !== (duration_frames === undefined)) {
          return fail('start_frame and duration_frames must be given together, or both omitted for the whole current timeline');
        }
        const range = start_frame !== undefined && duration_frames !== undefined ? { startFrame: start_frame, durationFrames: duration_frames } : undefined;
        const r = await runSnippet(addLowerThirdSnippet(text, style, track_index, x_pct, y_pct, opacity, { font, color, size }, range));
        return 'result' in r ? r.result : ok(r.data);
      }),
  );
}
