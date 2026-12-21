// The response channel: the bridge combines its session record and the latest response into one
// `{session, resp}` JSON object, hex-encodes it into the Note of a marker named RLBSIG on a
// dedicated timeline, then exports that timeline to OTIO (a JSON format) at
// `<state_dir>/rlb_channel.otio`. Replaces the Fusion.prefs channel this project used through
// 0.2.0: fusion:SavePrefs is nil on every alias, measured on Resolve 21.2.2 (an unfixed upstream
// regression). The channel path is deterministic (no "newest profile" search, unlike prefs): both
// sides derive it the same way from state_dir.
import * as z from 'zod/v4';

export const CHANNEL_FILE_NAME = 'rlb_channel.otio';
export const CHANNEL_MARKER_NAME = 'RLBSIG';

/** Lowercase-hex-of-UTF-8 to string. Throws on odd length or a non-hex character. */
export function decodeHex(hex: string): string {
  if (hex.length % 2 !== 0) throw new Error(`hex body has odd length ${hex.length}`);
  if (!/^[0-9a-fA-F]*$/.test(hex)) throw new Error('hex body contains a non-hex character');
  return Buffer.from(hex, 'hex').toString('utf8');
}

interface OtioMarker {
  name?: unknown;
  metadata?: { Resolve_OTIO?: { Note?: unknown } };
}

/** A named marker's Note field (still hex) in an OTIO document, or undefined when absent. Shared by
 * the response channel (RLBSIG, below) and the request OTIO test helpers (RLBREQ, requestOtio.ts). */
export function extractMarkerNoteHex(text: string, markerName: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`channel file is not valid JSON: ${(err as Error).message}`);
  }
  const markers = (parsed as { tracks?: { markers?: unknown } } | null)?.tracks?.markers;
  if (!Array.isArray(markers)) return undefined;
  for (const m of markers as OtioMarker[]) {
    if (m && m.name === markerName) {
      const note = m.metadata?.Resolve_OTIO?.Note;
      return typeof note === 'string' ? note : undefined;
    }
  }
  return undefined;
}

/** The RLBSIG marker's Note field (still hex), or undefined when the OTIO file has no such marker. */
export function extractNoteHex(text: string): string | undefined {
  return extractMarkerNoteHex(text, CHANNEL_MARKER_NAME);
}

/** `session` and `resp`, still as `unknown`: callers validate only the field they need right now. */
export interface ChannelBody {
  sessionRaw?: unknown;
  respRaw?: unknown;
}

/** Decodes the OTIO file down to the bridge's combined body. `{}` when there is no RLBSIG marker yet
 * (the bridge has not written its first channel save): this is the normal pre-start state, not an error. */
export function extractChannelBody(text: string): ChannelBody {
  const noteHex = extractNoteHex(text);
  if (noteHex === undefined) return {};
  const inner = decodeHex(noteHex);
  let json: unknown;
  try {
    json = JSON.parse(inner);
  } catch (err) {
    throw new Error(`channel body is not valid JSON: ${(err as Error).message}`);
  }
  if (typeof json !== 'object' || json === null) throw new Error('channel body is not an object');
  const obj = json as Record<string, unknown>;
  return { sessionRaw: obj.session ?? undefined, respRaw: obj.resp ?? undefined };
}

export const EnvelopeSchema = z.looseObject({
  v: z.literal(1),
  id: z.string(),
  session: z.string(),
  op: z.string(),
  ok: z.boolean(),
  bridge: z.string(),
  ms: z.number().optional(),
  truncated: z.boolean().optional(),
  result_bytes: z.number().optional(),
  prints_dropped: z.number().optional(),
  extra_returns: z.number().optional(),
  /** A string for Lua string errors; an object when the chunk raised a table. */
  error: z.unknown().optional(),
  prints: z.array(z.string()).optional(),
  result: z.unknown().optional(),
});
export type Envelope = z.infer<typeof EnvelopeSchema>;

export const SessionSchema = z.looseObject({
  v: z.number().optional(),
  session: z.string(),
  state: z.enum(['running', 'stopped', 'error']),
  pid: z.number().optional(),
  started: z.number().optional(),
  stopped: z.number().optional(),
  product: z.string().optional(),
  version: z.string().optional(),
  profile: z.string().optional(),
  bridge: z.string().optional(),
  state_dir: z.string().optional(),
  state_dir_source: z.string().optional(),
  error: z.string().optional(),
});
export type Session = z.infer<typeof SessionSchema>;

function issueText(issues: { path: PropertyKey[]; message: string }[]): string {
  return issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
}

/** Validates the session field. `raw` undefined/null (no session written yet) returns undefined. */
export function parseSessionField(raw: unknown): Session | undefined {
  if (raw === undefined || raw === null) return undefined;
  const parsed = SessionSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`session is malformed: ${issueText(parsed.error.issues)}`);
  return parsed.data;
}

/** Validates the response field. Throws on `raw` undefined/null: callers check for a matching id first. */
export function parseEnvelopeField(raw: unknown): Envelope {
  const parsed = EnvelopeSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`response envelope is malformed: ${issueText(parsed.error.issues)}`);
  const env = parsed.data;
  if (env.result === undefined) env.result = null;
  return env;
}
