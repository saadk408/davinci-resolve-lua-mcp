// The file-name response channel (Resolve 21.2+, where fusion:SavePrefs is gone). The bridge cannot
// write file contents, but the documented Resolve:ExportKeyboardPreset(preset, path) creates a file
// at any path, so the data travels in the file NAMES under <stateDir>/out; the contents are ignored:
//   <kind>.<key>.<tag>.<total>.<seq>.<base64url chunk>.x
//   kind r: key = request id, tag = first 8 characters of the session (two loops may answer one "*")
//   kind s: key = session id, tag = "r" (running), "d" (running, cannot read a request),
//           "x" (stopped) or "e" (failed to start)
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { parseEnvelope, parseSession, type Envelope, type Session } from './prefs.js';

export const OUT_DIR = 'out';
const NAME_RE = /^([rs])\.([A-Za-z0-9_-]{1,64})\.([A-Za-z0-9-]{1,8})\.(\d{1,5})\.(\d{1,5})\.([A-Za-z0-9_-]*)\.x$/;
/** Session files of an older bridge are removed only after this long, so a starting loop is never raced. */
const STALE_SESSION_MS = 60_000;

export interface OutGroup {
  kind: 'r' | 's';
  key: string;
  tag: string;
  names: string[];
  /** The decoded text once every chunk is there. */
  text?: string;
}

/** Group file names into messages; a group is complete when chunks 1..total are all present. */
export function groupNames(names: readonly string[]): OutGroup[] {
  const groups = new Map<string, { g: OutGroup; total: number; chunks: Map<number, string> }>();
  for (const name of names) {
    const m = NAME_RE.exec(name);
    if (!m) continue;
    const id = `${m[1]}.${m[2]}.${m[3]}.${m[4]}`;
    let e = groups.get(id);
    if (!e) {
      e = { g: { kind: m[1] as 'r' | 's', key: m[2] as string, tag: m[3] as string, names: [] }, total: Number(m[4]), chunks: new Map() };
      groups.set(id, e);
    }
    e.g.names.push(name);
    e.chunks.set(Number(m[5]), m[6] as string);
  }
  const out: OutGroup[] = [];
  for (const { g, total, chunks } of groups.values()) {
    if (total > 0 && chunks.size === total) {
      let body = '';
      let complete = true;
      for (let i = 1; i <= total && complete; i++) {
        const c = chunks.get(i);
        if (c === undefined) complete = false;
        else body += c;
      }
      if (complete) g.text = Buffer.from(body, 'base64url').toString('utf8');
    }
    out.push(g);
  }
  return out;
}

const toHex = (s: string): string => Buffer.from(s, 'utf8').toString('hex');

export class Outbox {
  readonly dir: string;
  constructor(stateDir: string) {
    this.dir = path.join(stateDir, OUT_DIR);
  }

  /** The bridge cannot create folders: the server does, at startup and before every request. */
  async ensure(): Promise<void> {
    await fsp.mkdir(this.dir, { recursive: true, mode: 0o700 });
  }

  private async groups(): Promise<OutGroup[]> {
    try {
      return groupNames(await fsp.readdir(this.dir));
    } catch {
      return [];
    }
  }

  private async remove(names: readonly string[]): Promise<void> {
    await Promise.all(names.map((n) => fsp.unlink(path.join(this.dir, n)).catch(() => undefined)));
  }

  /** Lock owner only: nobody is waiting for these any more (late or duplicate answers). */
  async clearResponses(): Promise<void> {
    for (const g of await this.groups()) if (g.kind === 'r') await this.remove(g.names);
  }

  /** The newest session on record; a stopped record overrides the running one of the same session. */
  async readSession(): Promise<Session | undefined> {
    const found: { s: Session; mtimeMs: number; names: string[] }[] = [];
    for (const g of await this.groups()) {
      if (g.kind !== 's' || g.text === undefined) continue;
      try {
        const s = parseSession(toHex(g.text));
        const st = await fsp.stat(path.join(this.dir, g.names[0] as string));
        found.push({ s, mtimeMs: st.mtimeMs, names: g.names });
      } catch {
        // vanished, or not one of ours
      }
    }
    found.sort((a, b) => (b.s.started ?? 0) - (a.s.started ?? 0) || (b.s.stopped ?? 0) - (a.s.stopped ?? 0) || b.mtimeMs - a.mtimeMs);
    const best = found[0];
    if (!best) return undefined;
    for (const f of found) {
      if (f.s.session !== best.s.session && Date.now() - f.mtimeMs > STALE_SESSION_MS) await this.remove(f.names);
    }
    return best.s;
  }

  /** The complete answer to request `id`, removed from disk once read. Throws when it is malformed. */
  async takeResponse(id: string, session: string): Promise<Envelope | undefined> {
    const mine = (await this.groups()).filter((g) => g.kind === 'r' && g.key === id && g.text !== undefined);
    const hit = mine.find((g) => session.startsWith(g.tag)) ?? mine[0];
    if (!hit || hit.text === undefined) return undefined;
    await this.remove(hit.names);
    return parseEnvelope(toHex(hit.text));
  }
}
