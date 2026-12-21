// A fake of the in-Resolve bridge for the Node tests: polls `<stateDir>/next.otio`, extracts and
// parses the exact request text the server hex-encoded into its RLBREQ marker (what the real
// bridge gets back from ImportTimelineFromFile, since loadfile is nil in the Scripts-menu host),
// and answers by rewriting `<stateDir>/rlb_channel.otio` (a marker named RLBSIG on one track, its
// Note the hex of the combined `{session, resp}` body) via tmp + rename, like the real bridge's
// Export. It reproduces the bridge behaviours the server can observe (id de-duplication, one write
// for stop with state "stopped", error envelopes with result null and prints) and offers failure
// modes for the protocol tests.
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { retryTransient } from '../../src/protocol.js';
import { CHANNEL_FILE_NAME, CHANNEL_MARKER_NAME, decodeHex, extractMarkerNoteHex } from '../../src/channel.js';
import { REQUEST_MARKER_NAME } from '../../src/requestOtio.js';

export const BRIDGE_TAG = 'resolve_mcp_bridge v0.4.0';

export interface ParsedRequest {
  v: number;
  id: string;
  session: string;
  op: string;
  ts: number;
  max_kb: number;
  code?: string;
}

/** Parse the request file the server writes (formatRequest in src/lua.ts). */
export function parseRequestFile(text: string): ParsedRequest {
  const field = (name: string): string | undefined => {
    const m = new RegExp(`^  ${name} = (.*?),$`, 'm').exec(text);
    return m?.[1];
  };
  const unquote = (s: string | undefined): string | undefined => {
    if (s === undefined) return undefined;
    if (!s.startsWith('"') || !s.endsWith('"')) throw new Error(`not a quoted Lua string: ${s}`);
    return s.slice(1, -1).replace(/\\(\d{3}|.)/g, (_m, g: string) => {
      if (/^\d{3}$/.test(g)) return String.fromCharCode(Number(g));
      return { n: '\n', r: '\r', t: '\t', '\\': '\\', '"': '"' }[g] ?? g;
    });
  };
  const codeMatch = /^  code = \[(=*)\[\n([\s\S]*?)\]\1\],\n/m.exec(text);
  const out: ParsedRequest = {
    v: Number(field('v')),
    id: unquote(field('id')) ?? '',
    session: unquote(field('session')) ?? '',
    op: unquote(field('op')) ?? '',
    ts: Number(field('ts')),
    max_kb: Number(field('max_kb')),
  };
  if (codeMatch) out.code = codeMatch[2] ?? '';
  return out;
}

export interface FakeResponse {
  ok: boolean;
  result?: unknown;
  error?: unknown;
  prints?: string[];
  ms?: number;
  truncated?: boolean;
  result_bytes?: number;
  prints_dropped?: number;
  extra_returns?: number;
}

export type Responder = (req: ParsedRequest) => FakeResponse | Promise<FakeResponse>;

export type FakeMode = 'normal' | 'silent' | 'late' | 'garbage_hex' | 'garbage_json' | 'bad_envelope' | 'half_written' | 'wrong_id';

export interface FakeBridgeOptions {
  stateDir: string;
  session?: string;
  pid?: number;
  state?: 'running' | 'stopped' | 'error';
  error?: string;
  responder?: Responder;
  /** Delay before answering (ms). */
  delayMs?: number;
  mode?: FakeMode;
  /** For mode 'late': answer this long after the request appeared. */
  lateMs?: number;
  profile?: string;
  pollMs?: number;
  /** The bridge's own idea of its state dir, written into the session record. */
  bridgeStateDir?: string;
}

export interface FakeBridge {
  readonly session: string;
  readonly channelPath: string;
  readonly requests: ParsedRequest[];
  /** Rewrite the channel with the current session record (and no response). */
  writeSession(state?: 'running' | 'stopped' | 'error', extra?: Record<string, unknown>): Promise<void>;
  /** Write a raw Note value (tests for malformed bodies); `undefined` removes the marker entirely. */
  writeRaw(noteValue: string | undefined, opts?: { truncateFile?: boolean }): Promise<void>;
  stop(): void;
}

export function hex(s: string): string {
  return Buffer.from(s, 'utf8').toString('hex');
}

/** An OTIO document with, at most, one RLBSIG marker carrying `note` in its Resolve_OTIO.Note. */
export function renderOtio(note: string | undefined, opts: { truncateFile?: boolean } = {}): string {
  const markers =
    note === undefined
      ? []
      : [
          {
            OTIO_SCHEMA: 'Marker.2',
            metadata: { Resolve_OTIO: { Keywords: [], Note: note } },
            name: CHANNEL_MARKER_NAME,
            color: 'Blue',
            marked_range: {
              OTIO_SCHEMA: 'TimeRange.1',
              duration: { OTIO_SCHEMA: 'RationalTime.1', rate: 25, value: 1 },
              start_time: { OTIO_SCHEMA: 'RationalTime.1', rate: 25, value: 0 },
            },
          },
        ];
  const doc = {
    OTIO_SCHEMA: 'Timeline.1',
    metadata: { Resolve_OTIO: { 'Resolve OTIO Meta Version': '1.0' } },
    name: '',
    tracks: { OTIO_SCHEMA: 'Stack.1', metadata: {}, name: '', source_range: null, effects: [], markers, enabled: true, children: [] },
  };
  const text = JSON.stringify(doc);
  // Export() atomicity is unmeasured; simulates a read that lands mid-write, not a parse edge case.
  return opts.truncateFile ? text.slice(0, Math.floor(text.length / 2)) : text;
}

export function envelopeObj(req: ParsedRequest, session: string, r: FakeResponse): Record<string, unknown> {
  const env: Record<string, unknown> = { v: 1, id: req.id, session, op: req.op, ok: r.ok };
  if (r.ms !== undefined) env['ms'] = r.ms;
  if (r.truncated) env['truncated'] = true;
  if (r.result_bytes !== undefined) env['result_bytes'] = r.result_bytes;
  if (r.prints_dropped !== undefined) env['prints_dropped'] = r.prints_dropped;
  if (r.extra_returns !== undefined) env['extra_returns'] = r.extra_returns;
  if (r.error !== undefined) env['error'] = r.error;
  if (r.prints !== undefined) env['prints'] = r.prints;
  env['result'] = r.result === undefined ? null : r.result;
  env['bridge'] = BRIDGE_TAG;
  return env;
}

export async function startFakeBridge(opts: FakeBridgeOptions): Promise<FakeBridge> {
  const session = opts.session ?? 'fake-session-1234';
  const pid = opts.pid ?? process.pid;
  const mode = opts.mode ?? 'normal';
  const channelPath = path.join(opts.stateDir, CHANNEL_FILE_NAME);
  const requestPath = path.join(opts.stateDir, 'next.otio');
  const started = Math.floor(Date.now() / 1000);
  const seen = new Set<string>();
  const requests: ParsedRequest[] = [];
  let state: 'running' | 'stopped' | 'error' = opts.state ?? 'running';
  let lastResp: Record<string, unknown> | undefined;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let busy = false;

  const responder: Responder =
    opts.responder ??
    ((req) => {
      if (req.op === 'ping') {
        return {
          ok: true,
          result: { ok: true, product: 'DaVinci Resolve', version: '21.1.0.17', pid, session, state_dir: opts.bridgeStateDir ?? opts.stateDir, uptime_s: 1, bridge: BRIDGE_TAG, session_saved: true, start_save: { ok: true, attempts: 1, ms: 2 } },
        };
      }
      if (req.op === 'stop') return { ok: true, result: { ok: true, session } };
      return { ok: true, result: { ok: true, echo: req.code }, prints: [], ms: 1 };
    });

  const sessionObj = (st: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    v: 1,
    session,
    pid,
    started,
    product: 'DaVinci Resolve',
    version: '21.1.0.17',
    profile: opts.profile ?? `${opts.stateDir}/FakeProfile`,
    state: st,
    bridge: BRIDGE_TAG,
    state_dir: opts.bridgeStateDir ?? opts.stateDir,
    state_dir_source: 'stamp',
    ...(st === 'error' ? { error: opts.error ?? 'fake start failure' } : {}),
    ...extra,
  });

  async function writeNote(note: string | undefined, renderOpts: { truncateFile?: boolean } = {}): Promise<void> {
    const tmp = `${channelPath}.tmp${process.pid}`;
    await fsp.writeFile(tmp, renderOtio(note, renderOpts), 'utf8');
    // Node holds the file open with share-delete, so the replace normally succeeds on Windows; an AV scanner does not.
    await retryTransient(() => fsp.rename(tmp, channelPath), { delayMs: 10 });
  }

  async function writeChannel(st: 'running' | 'stopped' | 'error', resp: Record<string, unknown> | undefined, extra: Record<string, unknown> = {}): Promise<void> {
    state = st;
    const body = `{"session":${JSON.stringify(sessionObj(st, extra))},"resp":${resp === undefined ? 'null' : JSON.stringify(resp)}}`;
    await writeNote(hex(body));
  }

  const writeSession = async (st: 'running' | 'stopped' | 'error' = state, extra: Record<string, unknown> = {}): Promise<void> => {
    await writeChannel(st, lastResp, extra);
  };

  const writeRaw = async (noteValue: string | undefined, renderOpts: { truncateFile?: boolean } = {}): Promise<void> => {
    await writeNote(noteValue, renderOpts);
  };

  async function answer(req: ParsedRequest): Promise<void> {
    if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
    const r = await responder(req);
    const respObj = envelopeObj(req, session, r);
    switch (mode) {
      case 'garbage_hex':
        await writeNote(`zz${hex(JSON.stringify({ session: sessionObj(state), resp: respObj })).slice(2)}`);
        return;
      case 'garbage_json':
        await writeNote(hex('{"session":'));
        return;
      case 'bad_envelope': {
        // Valid hex and JSON, our id, but the envelope itself fails schema (no `ok`, no `bridge`).
        const broken = { v: 1, id: respObj['id'], session, op: req.op };
        lastResp = broken;
        await writeChannel(state, broken);
        return;
      }
      case 'wrong_id': {
        const wrong = { ...respObj, id: `other${String(respObj['id']).slice(5)}` };
        await writeChannel(state, wrong);
        await new Promise((r2) => setTimeout(r2, 40));
        lastResp = respObj;
        await writeChannel(state, respObj);
        return;
      }
      case 'half_written':
        await writeNote(hex(JSON.stringify({ session: sessionObj(state), resp: respObj })), { truncateFile: true });
        await new Promise((r2) => setTimeout(r2, 60));
        lastResp = respObj;
        await writeChannel(state, respObj);
        return;
      default:
        break;
    }
    if (req.op === 'stop') {
      lastResp = respObj;
      await writeChannel('stopped', respObj, { stopped: Math.floor(Date.now() / 1000) });
      stopped = true;
      return;
    }
    lastResp = respObj;
    await writeChannel(state, respObj);
  }

  async function tick(): Promise<void> {
    if (busy || stopped) return;
    busy = true;
    try {
      let otioText: string;
      try {
        otioText = await fsp.readFile(requestPath, 'utf8');
      } catch {
        return;
      }
      let req: ParsedRequest;
      try {
        const noteHex = extractMarkerNoteHex(otioText, REQUEST_MARKER_NAME);
        if (noteHex === undefined) return;
        req = parseRequestFile(decodeHex(noteHex));
      } catch {
        return;
      }
      if (!req.id || seen.has(req.id)) return; // the bridge ignores a repeated id forever
      seen.add(req.id);
      requests.push(req);
      if (mode === 'silent') return;
      if (mode === 'late') {
        setTimeout(() => {
          void answer(req);
        }, opts.lateMs ?? 300);
        return;
      }
      await answer(req);
    } finally {
      busy = false;
    }
  }

  await writeSession(state);
  timer = setInterval(() => {
    void tick();
  }, opts.pollMs ?? 10);

  return {
    session,
    channelPath,
    requests,
    writeSession,
    writeRaw,
    stop: () => {
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
}
