// Phase 6 (add_end_card): scratch-timeline title build + compound + plain append, through the same
// rig as tools.test.ts (tests/helpers/rig.ts), kept in its own file per the split-by-domain convention.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rig, StubBridge, structured, text } from './helpers/rig.js';

test('add_end_card refuses without confirm, requires duration_frames and sends the build-compound-append Lua', async () => {
  const stub = new StubBridge().reply({
    result: { ok: true, timeline: 'TL', track_index: 1, unique_id: 'ec1', name: 'RLB End Card', media_unique_id: 'mp1', start: 91000, end: 91090, duration: 90 },
  });
  const r = await rig(stub);
  try {
    const refused = await r.client.callTool({
      name: 'add_end_card',
      arguments: { text: 'Merci', track_index: 1, duration_frames: 90 },
    });
    assert.equal(refused.isError, true);
    assert.match(text(refused), /confirm=true/);
    assert.equal(stub.calls.length, 0, 'refusal never reaches the bridge');

    const result = structured(
      await r.client.callTool({
        name: 'add_end_card',
        arguments: { text: 'Merci "beaucoup"\n', track_index: 1, duration_frames: 90, confirm: true },
      }),
    );
    assert.deepEqual(result, { timeline: 'TL', track_index: 1, unique_id: 'ec1', name: 'RLB End Card', media_unique_id: 'mp1', start: 91000, end: 91090, duration: 90 });
    const code = stub.lastCode();
    assert.match(code, /local track_index = 1/);
    assert.match(code, /local needed_frames = 90/);
    assert.match(code, /scratch:InsertFusionTitleIntoTimeline\("Text\+"\)/);
    assert.match(code, /SetInput\("StyledText", "Merci \\"beaucoup\\"\\n"\)/);
    assert.match(code, /item:SetEnd\(item:GetStart\(\) \+ needed_frames\)/);
    assert.match(code, /scratch:CreateCompoundClip\(/);
    assert.match(code, /mp:DeleteTimelines\(\{ scratch \}\)/);
    assert.match(code, /mp:AppendToTimeline\(\{ \{ mediaPoolItem = mpitem, trackIndex = track_index \} \}\)/);
    assert.doesNotMatch(code, /placed:SetStart\(/);
    assert.doesNotMatch(code, /placed:SetEnd\(/);
  } finally {
    await r.close();
  }
});

test('add_end_card surfaces a missing track or a build/placement failure as isError', async () => {
  const stub = new StubBridge().reply(
    { result: { ok: false, error: 'video track 3 does not exist: the timeline has 1 video track(s); add one in Resolve first', track_count: 1 } },
    { result: { ok: false, error: 'CreateCompoundClip returned nil' } },
  );
  const r = await rig(stub);
  try {
    const badTrack = await r.client.callTool({
      name: 'add_end_card',
      arguments: { text: 'Merci', track_index: 3, duration_frames: 90, confirm: true },
    });
    assert.equal(badTrack.isError, true);
    assert.match(text(badTrack), /video track 3 does not exist/);

    const buildFailed = await r.client.callTool({
      name: 'add_end_card',
      arguments: { text: 'Merci', track_index: 1, duration_frames: 90, confirm: true },
    });
    assert.equal(buildFailed.isError, true);
    assert.match(text(buildFailed), /CreateCompoundClip returned nil/);
  } finally {
    await r.close();
  }
});
