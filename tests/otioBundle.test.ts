// Unit tests for otioBundle.ts's hand-rolled stored-only ZIP writer and OTIO reference walker, in
// isolation from the MCP plumbing (see toolsOtioFallback.test.ts for the tool-level fallback).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildOtiozFallback, removeOtiozFallback } from '../src/otioBundle.js';
import { makeTempDirs } from './helpers/tmp.js';

// Reads back a stored-only (uncompressed) ZIP built by buildZipStored: sequential local file
// headers only, stopping at the central directory signature. Good enough to verify our own
// writer's output without pulling in a real zip library.
function readStoredZip(buf: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 4 <= buf.length && buf.readUInt32LE(offset) === 0x04034b50) {
    const nameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);
    const size = buf.readUInt32LE(offset + 18);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const name = buf.toString('utf8', nameStart, nameStart + nameLen);
    entries.set(name, buf.subarray(dataStart, dataStart + size));
    offset = dataStart + size;
  }
  return entries;
}

function minimalOtio(targetUrls: string[]): string {
  return JSON.stringify({
    OTIO_SCHEMA: 'Timeline.1',
    name: 't',
    tracks: {
      OTIO_SCHEMA: 'Stack.1',
      children: [
        {
          OTIO_SCHEMA: 'Track.1',
          name: 'V1',
          kind: 'Video',
          children: targetUrls.map((url, i) => ({
            OTIO_SCHEMA: 'Clip.1',
            name: `s${i}`,
            media_reference: { OTIO_SCHEMA: 'ExternalReference.1', target_url: url },
          })),
        },
      ],
    },
  });
}

test('buildOtiozFallback embeds the referenced media and rewrites target_url to a relative media/ path', async () => {
  const dirs = await makeTempDirs();
  try {
    const mediaPath = path.join(dirs.root, 'clip.mp4');
    const mediaBytes = Buffer.from('fake mp4 bytes for a round-trip check');
    await fsp.writeFile(mediaPath, mediaBytes);

    const otioPath = path.join(dirs.root, 'plan.otio');
    await fsp.writeFile(otioPath, minimalOtio([pathToFileURL(mediaPath).href]));

    const built = await buildOtiozFallback(otioPath, dirs.stateDir);
    try {
      assert.equal(built.mediaCount, 1);
      assert.equal(path.dirname(built.bundlePath), dirs.stateDir);

      const zipBuf = await fsp.readFile(built.bundlePath);
      const zip = readStoredZip(zipBuf);
      assert.equal(zip.get('version.txt')?.toString('utf8'), '1.0.0');

      const content = JSON.parse(zip.get('content.otio')!.toString('utf8'));
      const rewrittenUrl = content.tracks.children[0].children[0].media_reference.target_url;
      assert.equal(rewrittenUrl, 'media/clip.mp4');
      assert.deepEqual(zip.get('media/clip.mp4'), mediaBytes, 'embedded media bytes match the source file exactly');
    } finally {
      await removeOtiozFallback(built.bundlePath);
    }
    assert.equal(await fsp.access(built.bundlePath).then(() => true, () => false), false, 'the bundle is removed after cleanup');
  } finally {
    await dirs.cleanup();
  }
});

test('buildOtiozFallback dedupes two clips that reference the same file into one media entry', async () => {
  const dirs = await makeTempDirs();
  try {
    const mediaPath = path.join(dirs.root, 'shared.mp4');
    await fsp.writeFile(mediaPath, Buffer.from('shared bytes'));
    const url = pathToFileURL(mediaPath).href;

    const otioPath = path.join(dirs.root, 'plan.otio');
    await fsp.writeFile(otioPath, minimalOtio([url, url]));

    const built = await buildOtiozFallback(otioPath, dirs.stateDir);
    try {
      assert.equal(built.mediaCount, 1, 'one physical file, one embedded entry, even though two clips reference it');
      const zip = readStoredZip(await fsp.readFile(built.bundlePath));
      const content = JSON.parse(zip.get('content.otio')!.toString('utf8'));
      const urls = content.tracks.children[0].children.map((c: { media_reference: { target_url: string } }) => c.media_reference.target_url);
      assert.deepEqual(urls, ['media/shared.mp4', 'media/shared.mp4']);
    } finally {
      await removeOtiozFallback(built.bundlePath);
    }
  } finally {
    await dirs.cleanup();
  }
});

test('buildOtiozFallback rejects a reference to media that does not exist and leaves no bundle behind', async () => {
  const dirs = await makeTempDirs();
  try {
    const otioPath = path.join(dirs.root, 'plan.otio');
    await fsp.writeFile(otioPath, minimalOtio([pathToFileURL(path.join(dirs.root, 'missing.mp4')).href]));

    await assert.rejects(() => buildOtiozFallback(otioPath, dirs.stateDir));
    const leftovers = (await fsp.readdir(dirs.stateDir)).filter((f) => f.startsWith('import_fallback_'));
    assert.deepEqual(leftovers, []);
  } finally {
    await dirs.cleanup();
  }
});

test('removeOtiozFallback is a no-op when the file is already gone', async () => {
  const dirs = await makeTempDirs();
  try {
    await assert.doesNotReject(() => removeOtiozFallback(path.join(dirs.root, 'never-existed.otioz')));
  } finally {
    await dirs.cleanup();
  }
});
