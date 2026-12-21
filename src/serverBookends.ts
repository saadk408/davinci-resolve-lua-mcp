// Phase 6 (intro/outro bookends), a new tool domain from the start (lua/bookends.ts explains why
// it is not folded into lua/titles.ts or lua/logo.ts). registerBookendTools is called once from
// createServer with the already-built guard()/runSnippet() closures.
import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { addIntroOutroSnippet } from './lua.js';
import type { Envelope } from './channel.js';
import { anyRecord, fail, ok, type ToolResult } from './serverSupport.js';

export type BookendToolName = 'add_intro_outro';

export interface BookendToolDeps {
  guard: (tool: BookendToolName, fn: () => Promise<ToolResult>) => Promise<ToolResult>;
  runSnippet: (code: string, timeoutMs?: number) => Promise<{ data: Record<string, unknown>; env: Envelope } | { result: ToolResult }>;
}

const bookendSchema = z
  .object({
    media_unique_id: z.string().min(1).max(200).describe('Media Pool item unique_id (a video clip), from import_media.'),
    track_index: z.int().min(1).max(500).describe('1-based video track; must already exist, never created here.'),
  })
  .optional()
  .describe('Omit to skip this end.');

export function registerBookendTools(server: McpServer, deps: BookendToolDeps): void {
  const { guard, runSnippet } = deps;

  // 46. add_intro_outro ---------------------------------------------------------------------------
  server.registerTool(
    'add_intro_outro',
    {
      title: 'Insert an intro and/or append an outro',
      description:
        'Places a Media Pool clip (typically a brand-kit bumper) at the very start and/or end of the current timeline. The outro is a plain AppendToTimeline onto a video track that must already exist, like add_overlay — it only ever lands after whatever is already there. The intro is a true ripple insert: there is no API to ripple-insert an arbitrary clip (only built-in titles/generators can do that), so every item on every video, audio and subtitle track is moved later by the intro\'s own duration (measured live by a placement validation that reversibly appends then lifts the clip before anything is shifted), then the intro is placed at the very start with TimelineItem:SetPosition (measured: SetStart/SetEnd is not safe for a long-distance move across occupied content, it silently overwrites what lies in between; SetPosition is atomic). Markers are NOT shifted along with the intro; re-create them with add_markers_batch afterward if needed. At least one of intro/outro must be given. Requires confirm=true: the intro reorders the entire timeline, and either one adds a permanent, visible clip.',
      inputSchema: z.object({
        intro: bookendSchema,
        outro: bookendSchema,
        confirm: z.boolean().default(false).describe('Must be true: the intro reorders the whole timeline, and either end adds a permanent, visible clip.'),
      }),
      outputSchema: z.looseObject({
        timeline: z.string(),
        intro: anyRecord.nullable().optional(),
        outro: anyRecord.nullable().optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ intro, outro, confirm }) =>
      guard('add_intro_outro', async () => {
        if (!intro && !outro) return fail('at least one of intro or outro must be given');
        if (!confirm) return fail('refused: adding an intro/outro needs confirm=true; ask the user, then call again');
        const introPlacement = intro ? { mediaUniqueId: intro.media_unique_id, trackIndex: intro.track_index } : undefined;
        const outroPlacement = outro ? { mediaUniqueId: outro.media_unique_id, trackIndex: outro.track_index } : undefined;
        const r = await runSnippet(addIntroOutroSnippet(introPlacement, outroPlacement));
        return 'result' in r ? r.result : ok(r.data);
      }),
  );
}
