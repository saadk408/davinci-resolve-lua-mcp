// Fallback used by import_timeline_file when a direct ImportTimelineFromFile fails: wraps a
// plain .otio file into a self-contained .otioz zip bundle (the format OpenTimelineIO's own
// `otioz` adapter produces) and retries from that instead.
//
// Measured live (2026-12-21) against DaVinci Resolve 21.2.2.9 Free: ImportTimelineFromFile
// unpredictably returns nil for a plain single-file .otio placed in some directories, even with
// byte-identical content to one that imports fine elsewhere -- confirmed directory-dependent, not
// content-dependent (same bytes, different outcome by location), not a one-time race (fails on a
// directory's very first-ever query and a multi-minute wait does not clear it), and not fixed by
// retrying the same call. A self-contained .otioz bundle reliably imports regardless of directory,
// but only when it actually embeds every referenced media file: OTIO's own writer always copies
// media in (there is no reference-by-path option), and a hand-built bundle confirmed live that an
// otioz with missing/unembedded media also returns nil. So this fallback pays that copy cost --
// used only once the direct, zero-copy import has already failed.
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = CRC_TABLE[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(d: Date): { time: number; date: number } {
  const time = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((Math.floor(d.getSeconds() / 2)) & 0x1f);
  const year = Math.max(0, d.getFullYear() - 1980) & 0x7f;
  const date = (year << 9) | (((d.getMonth() + 1) & 0xf) << 5) | (d.getDate() & 0x1f);
  return { time, date };
}

interface ZipEntry {
  name: string;
  data: Buffer;
}

// A minimal, stored-only (uncompressed) ZIP writer: no dependency, and the bundles this builds
// are small enough (one project's worth of referenced source clips) that skipping deflate is an
// acceptable trade for a fallback path that is only ever exercised after a failed import.
function buildZipStored(entries: ZipEntry[]): Buffer {
  const { time, date } = dosDateTime(new Date());
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const crc = crc32(entry.data);
    const size = entry.data.length;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(size, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, entry.data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(size, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + entry.data.length;
  }
  const centralStart = offset;
  const centralBuf = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(centralStart, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralBuf, end]);
}

// Walks the whole parsed OTIO JSON tree (any nesting: Clip.1's singular media_reference, Clip.2's
// media_references dict, anything nested inside a Stack/Track/effect/metadata) and calls onRef for
// every object that looks like an ExternalReference-family media reference.
function walkExternalReferences(node: unknown, onRef: (obj: Record<string, unknown>) => void): void {
  if (Array.isArray(node)) {
    for (const item of node) walkExternalReferences(item, onRef);
    return;
  }
  if (node && typeof node === 'object') {
    const obj = node as Record<string, unknown>;
    const schema = obj.OTIO_SCHEMA;
    if (typeof schema === 'string' && schema.startsWith('ExternalReference') && typeof obj.target_url === 'string') {
      onRef(obj);
    }
    for (const key of Object.keys(obj)) walkExternalReferences(obj[key], onRef);
  }
}

function targetUrlToPath(targetUrl: string): string {
  return targetUrl.startsWith('file:') ? fileURLToPath(targetUrl) : targetUrl;
}

export interface OtiozBundleResult {
  bundlePath: string;
  mediaCount: number;
}

/**
 * Reads a plain .otio file, copies every ExternalReference media file it points at into a
 * temporary self-contained .otioz zip (version.txt + content.otio + media/<name> per clip,
 * matching OpenTimelineIO's own otioz layout) written under stagingDir, and returns its path.
 * Throws (ENOENT) if a referenced media file cannot be read; nothing partial is left behind in
 * that case, since the zip is only written once every entry is ready in memory.
 */
export async function buildOtiozFallback(otioFilePath: string, stagingDir: string): Promise<OtiozBundleResult> {
  const raw = await fsp.readFile(otioFilePath, 'utf8');
  const parsed: unknown = JSON.parse(raw);

  const refs: Record<string, unknown>[] = [];
  walkExternalReferences(parsed, (obj) => refs.push(obj));

  const usedNames = new Set<string>();
  const pathToEntryName = new Map<string, string>();
  for (const obj of refs) {
    const localPath = targetUrlToPath(obj.target_url as string);
    if (pathToEntryName.has(localPath)) continue;
    const base = path.basename(localPath) || 'media';
    const ext = path.extname(base);
    const stem = base.slice(0, base.length - ext.length);
    let name = base;
    let i = 1;
    while (usedNames.has(name)) {
      name = `${stem}_${i}${ext}`;
      i++;
    }
    usedNames.add(name);
    pathToEntryName.set(localPath, name);
  }

  const mediaEntries: ZipEntry[] = [];
  for (const [localPath, name] of pathToEntryName) {
    const data = await fsp.readFile(localPath);
    mediaEntries.push({ name: `media/${name}`, data });
  }

  for (const obj of refs) {
    const localPath = targetUrlToPath(obj.target_url as string);
    const name = pathToEntryName.get(localPath);
    if (name) obj.target_url = `media/${name}`;
  }

  const entries: ZipEntry[] = [
    { name: 'version.txt', data: Buffer.from('1.0.0', 'utf8') },
    { name: 'content.otio', data: Buffer.from(JSON.stringify(parsed), 'utf8') },
    ...mediaEntries,
  ];
  const zip = buildZipStored(entries);
  const bundlePath = path.join(stagingDir, `import_fallback_${randomBytes(6).toString('hex')}.otioz`);
  await fsp.writeFile(bundlePath, zip);
  return { bundlePath, mediaCount: mediaEntries.length };
}

/**
 * Removes the bundle file and, best-effort, a same-stem sibling directory: measured live that
 * Resolve can extract an .otioz it imports into a plain folder named after the zip, alongside it
 * (confirmed once, with a Clip.2-schema bundle; never observed for this module's own Clip.1
 * bundles, but cheap to guard against regardless).
 */
export async function removeOtiozFallback(bundlePath: string): Promise<void> {
  const stem = bundlePath.slice(0, -path.extname(bundlePath).length);
  await fsp.rm(stem, { recursive: true, force: true });
  await fsp.rm(bundlePath, { force: true });
}
