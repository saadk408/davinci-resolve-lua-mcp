// Phase 6 (intro/outro bookends): add_intro_outro, through the same rig as tools.test.ts
// (tests/helpers/rig.ts), kept in its own file per the split-by-domain convention.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rig, StubBridge, structured, text } from './helpers/rig.js';

test('add_intro_outro refuses without confirm, requires at least one of intro/outro, and sends the probe-then-shift-then-place Lua for both ends', async () => {
  const stub = new StubBridge().reply({
    result: {
      ok: true,
      timeline: 'TL',
      intro: { unique_id: 'i1', name: 'intro.mov', track_index: 1, start: 90000, end: 90125, duration: 125, shifted_frames: 125 },
      outro: { unique_id: 'o1', name: 'outro.mov', track_index: 1, start: 91000, end: 91125, duration: 125 },
    },
  });
  const r = await rig(stub);
  try {
    const neither = await r.client.callTool({ name: 'add_intro_outro', arguments: { confirm: true } });
    assert.equal(neither.isError, true);
    assert.match(text(neither), /at least one of intro or outro/);
    assert.equal(stub.calls.length, 0, 'the neither-given check never reaches the bridge');

    const refused = await r.client.callTool({
      name: 'add_intro_outro',
      arguments: { intro: { media_unique_id: 'intro-id', track_index: 1 } },
    });
    assert.equal(refused.isError, true);
    assert.match(text(refused), /confirm=true/);
    assert.equal(stub.calls.length, 0, 'refusal never reaches the bridge');

    const result = structured(
      await r.client.callTool({
        name: 'add_intro_outro',
        arguments: {
          intro: { media_unique_id: 'intro "id"', track_index: 1 },
          outro: { media_unique_id: 'outro-id', track_index: 2 },
          confirm: true,
        },
      }),
    );
    assert.deepEqual(result['intro'], { unique_id: 'i1', name: 'intro.mov', track_index: 1, start: 90000, end: 90125, duration: 125, shifted_frames: 125 });
    assert.deepEqual(result['outro'], { unique_id: 'o1', name: 'outro.mov', track_index: 1, start: 91000, end: 91125, duration: 125 });
    const code = stub.lastCode();
    assert.match(code, /local intro_track = 1/);
    assert.match(code, /intro_media = find_item\(mp:GetRootFolder\(\), "intro \\"id\\""\)/);
    assert.match(code, /local outro_track = 2/);
    assert.match(code, /outro_media = find_item\(mp:GetRootFolder\(\), "outro-id"\)/);
    assert.match(code, /DeleteClips\(\{ probe_item \}, false\)/);
    assert.match(code, /table\.sort\(list, function\(a, b\) return a:GetEnd\(\) > b:GetEnd\(\) end\)/);
    assert.match(code, /for _, track_type in ipairs\(\{ "video", "audio", "subtitle" \}\) do/);
    assert.match(code, /intro_item:SetPosition\(\{ trackIndex = intro_track, startFrame = sf \}\)/);
  } finally {
    await r.close();
  }
});

test('add_intro_outro accepts intro only or outro only, and surfaces a probe/shift/place failure as isError', async () => {
  const stub = new StubBridge().reply(
    { result: { ok: true, timeline: 'TL', intro: { unique_id: 'i1', name: 'intro.mov', track_index: 1, start: 90000, end: 90125, duration: 125, shifted_frames: 125 }, outro: null } },
    { result: { ok: true, timeline: 'TL', intro: null, outro: { unique_id: 'o1', name: 'outro.mov', track_index: 1, start: 91000, end: 91125, duration: 125 } } },
    { result: { ok: false, error: 'intro: video track 3 does not exist: the timeline has 1 video track(s); add one in Resolve first' } },
    { result: { ok: false, error: 'intro: SetStart/SetEnd returned false while shifting video track 1 to make room; the timeline may be partially shifted -- check it in Resolve and consider restoring from a backup_project snapshot' } },
  );
  const r = await rig(stub);
  try {
    const introOnly = structured(
      await r.client.callTool({
        name: 'add_intro_outro',
        arguments: { intro: { media_unique_id: 'intro-id', track_index: 1 }, confirm: true },
      }),
    );
    assert.ok(introOnly['intro']);
    assert.equal(introOnly['outro'], null);
    let code = stub.lastCode();
    assert.doesNotMatch(code, /outro_track/);

    const outroOnly = structured(
      await r.client.callTool({
        name: 'add_intro_outro',
        arguments: { outro: { media_unique_id: 'outro-id', track_index: 1 }, confirm: true },
      }),
    );
    assert.ok(outroOnly['outro']);
    assert.equal(outroOnly['intro'], null);
    code = stub.lastCode();
    assert.doesNotMatch(code, /intro_track/);

    const badTrack = await r.client.callTool({
      name: 'add_intro_outro',
      arguments: { intro: { media_unique_id: 'intro-id', track_index: 3 }, confirm: true },
    });
    assert.equal(badTrack.isError, true);
    assert.match(text(badTrack), /video track 3 does not exist/);

    const shiftFailed = await r.client.callTool({
      name: 'add_intro_outro',
      arguments: { intro: { media_unique_id: 'intro-id', track_index: 1 }, confirm: true },
    });
    assert.equal(shiftFailed.isError, true);
    assert.match(text(shiftFailed), /partially shifted/);
  } finally {
    await r.close();
  }
});
