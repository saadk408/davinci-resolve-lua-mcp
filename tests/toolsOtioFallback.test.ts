// import_timeline_file's automatic .otioz fallback: measured live (2026-12-21) that
// ImportTimelineFromFile can return nil for a plain .otio depending only on its directory, not its
// content (see otioBundle.ts and CLAUDE.md "Resolve: measured facts"). These tests use the
// recording StubBridge, so they cover the retry/cleanup orchestration in server.ts, not the real
// bridge; otioBundle.test.ts covers the bundle-building logic itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { rig, StubBridge, structured } from './helpers/rig.js';

const NIL_IMPORT_ERROR = 'ImportTimelineFromFile returned nil: the file may not exist, be unreadable, or be an unsupported/invalid OTIO or FCPXML document';

function minimalOtio(targetUrl: string): string {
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
          children: [
            {
              OTIO_SCHEMA: 'Clip.1',
              name: 's01',
              media_reference: { OTIO_SCHEMA: 'ExternalReference.1', target_url: targetUrl },
            },
          ],
        },
      ],
    },
  });
}

async function writePlanAndMedia(root: string): Promise<string> {
  const mediaPath = path.join(root, 'clip.mp4');
  await fsp.writeFile(mediaPath, Buffer.from('fake media bytes'));
  const otioPath = path.join(root, 'plan.otio');
  await fsp.writeFile(otioPath, minimalOtio(pathToFileURL(mediaPath).href));
  return otioPath;
}

test('a nil ImportTimelineFromFile on a plain .otio retries once from a self-contained .otioz and succeeds', async () => {
  const stub = new StubBridge().reply(
    { result: { ok: false, error: NIL_IMPORT_ERROR, file_path: '/x/plan.otio' } },
    {
      result: {
        ok: true,
        dry_run: true,
        name: 'plan',
        file_path: '/x/bundle.otioz',
        linked_count: 1,
        missing_count: 0,
        linked: ['clip.mp4'],
        missing: [],
      },
    },
  );
  const r = await rig(stub);
  try {
    const otioPath = await writePlanAndMedia(r.dirs.root);
    const res = structured(await r.client.callTool({ name: 'import_timeline_file', arguments: { file_path: otioPath, dry_run: true } }));

    assert.equal(res['file_path'], otioPath, 'reports the original path the caller asked for, not the fallback bundle');
    assert.equal(res['missing_count'], 0);
    assert.equal(stub.calls.length, 2, 'exactly one retry, from the fallback bundle');
    assert.match(stub.calls[1]!.opts.code ?? '', /\.otioz/, 'the retry imports the fallback bundle');
    assert.match(stub.calls[1]!.opts.code ?? '', /timelineName = "plan"/, 'names the timeline after the caller\'s own file, not the generated bundle');

    const leftovers = (await fsp.readdir(r.dirs.stateDir)).filter((f) => f.startsWith('import_fallback_'));
    assert.deepEqual(leftovers, [], 'the fallback bundle is cleaned up afterward');
  } finally {
    await r.close();
  }
});

test('a non-nil Lua failure is returned as-is, with no fallback attempt', async () => {
  const stub = new StubBridge().reply({ result: { ok: false, error: 'some other Lua-side failure', file_path: '/x/plan.otio' } });
  const r = await rig(stub);
  try {
    const otioPath = await writePlanAndMedia(r.dirs.root);
    const res = await r.client.callTool({ name: 'import_timeline_file', arguments: { file_path: otioPath, dry_run: true } });

    assert.equal(res.isError, true);
    assert.equal(stub.calls.length, 1, 'no fallback retry for a different kind of failure');
  } finally {
    await r.close();
  }
});

test('a nil failure on a non-.otio file (e.g. .fcpxml) is returned as-is, with no fallback attempt', async () => {
  const stub = new StubBridge().reply({ result: { ok: false, error: NIL_IMPORT_ERROR, file_path: '/x/plan.fcpxml' } });
  const r = await rig(stub);
  try {
    const fcpxmlPath = path.join(r.dirs.root, 'plan.fcpxml');
    await fsp.writeFile(fcpxmlPath, '<fcpxml/>');
    const res = await r.client.callTool({ name: 'import_timeline_file', arguments: { file_path: fcpxmlPath, dry_run: true } });

    assert.equal(res.isError, true);
    assert.equal(stub.calls.length, 1, 'the fallback only ever applies to a plain .otio input');
  } finally {
    await r.close();
  }
});

test('when building the fallback bundle itself fails (e.g. a referenced file no longer exists), the original nil error is returned', async () => {
  const stub = new StubBridge().reply({ result: { ok: false, error: NIL_IMPORT_ERROR, file_path: '/x/plan.otio' } });
  const r = await rig(stub);
  try {
    const otioPath = path.join(r.dirs.root, 'plan.otio');
    await fsp.writeFile(otioPath, minimalOtio(pathToFileURL(path.join(r.dirs.root, 'missing.mp4')).href));
    const res = await r.client.callTool({ name: 'import_timeline_file', arguments: { file_path: otioPath, dry_run: true } });

    assert.equal(res.isError, true);
    assert.match((res.content as Array<{ text?: string }>)[0]?.text ?? '', /ImportTimelineFromFile returned nil/);
    assert.equal(stub.calls.length, 1, 'the bundle-build failure happens before any retry reaches the bridge');
  } finally {
    await r.close();
  }
});
