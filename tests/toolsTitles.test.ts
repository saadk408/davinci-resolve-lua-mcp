// Phase 6 (Fusion titles): add_title, through the same rig as tools.test.ts (tests/helpers/rig.ts),
// kept in its own file so tools.test.ts and this one both stay under their line caps.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rig, StubBridge, structured, text } from './helpers/rig.js';

test('add_title refuses without confirm, sends SetCurrentTimecode/InsertFusionTitleIntoTimeline/StyledText, and reports the inserted item', async () => {
  const stub = new StubBridge().reply({
    result: { ok: true, timeline: 'TL', unique_id: 't1', name: 'Text+', style: 'Text+', start: 90000, end: 90125, duration: 125 },
  });
  const r = await rig(stub);
  try {
    const refused = await r.client.callTool({
      name: 'add_title',
      arguments: { text: 'Hello', timecode: '01:00:00:00' },
    });
    assert.equal(refused.isError, true);
    assert.match(text(refused), /confirm=true/);
    assert.equal(stub.calls.length, 0, 'refusal never reaches the bridge');

    const r1 = structured(
      await r.client.callTool({
        name: 'add_title',
        arguments: { text: 'Hello "world"\n', timecode: '01:00:00:00', confirm: true },
      }),
    );
    assert.equal(r1['unique_id'], 't1');
    assert.equal(r1['name'], 'Text+');
    const code = stub.lastCode();
    assert.match(code, /SetCurrentTimecode\("01:00:00:00"\)/);
    assert.match(code, /InsertFusionTitleIntoTimeline\("Text\+"\)/);
    assert.match(code, /SetInput\("StyledText", "Hello \\"world\\"\\n"\)/);
  } finally {
    await r.close();
  }
});

test('add_title maps style "Scroll" and sends font/colour/size and a duration_s trim', async () => {
  const stub = new StubBridge().reply({
    result: { ok: true, timeline: 'TL', unique_id: 't2', name: 'Scroll', style: 'Scroll', start: 90000, end: 90075, duration: 75 },
  });
  const r = await rig(stub);
  try {
    const result = structured(
      await r.client.callTool({
        name: 'add_title',
        arguments: {
          text: 'Credits',
          timecode: '01:00:05:00',
          style: 'Scroll',
          font: 'Arial Bold',
          color: { r: 1, g: 0.5, b: 0 },
          size: 0.2,
          duration_s: 3,
          confirm: true,
        },
      }),
    );
    assert.equal(result['unique_id'], 't2');
    assert.equal(result['name'], 'Scroll');
    const code = stub.lastCode();
    assert.match(code, /InsertFusionTitleIntoTimeline\("Scroll"\)/);
    assert.match(code, /SetInput\("Font", "Arial Bold"\)/);
    assert.match(code, /SetInput\("Red1", 1\)/);
    assert.match(code, /SetInput\("Green1", 0\.5\)/);
    assert.match(code, /SetInput\("Blue1", 0\)/);
    assert.match(code, /SetInput\("Size", 0\.2\)/);
    assert.match(code, /duration_frames = math\.floor\(3 \* frame_rate \+ 0\.5\)/);
  } finally {
    await r.close();
  }
});

test('add_logo refuses without confirm, requires start_frame/duration_frames together, and sends AppendToTimeline/Scaling=Fit with the requested placement', async () => {
  const stub = new StubBridge().reply({
    result: {
      ok: true,
      timeline: 'TL',
      track_index: 3,
      unique_id: 'logo1',
      name: 'icon.png',
      start: 90000,
      end: 90500,
      duration: 500,
      zoom: 1,
      pan: 100,
      tilt: -50,
      rendered_width: 200,
      rendered_height: 192,
      properties: {},
    },
  });
  const r = await rig(stub);
  try {
    const refused = await r.client.callTool({
      name: 'add_logo',
      arguments: { media_unique_id: 'id "logo"', track_index: 3 },
    });
    assert.equal(refused.isError, true);
    assert.match(text(refused), /confirm=true/);
    assert.equal(stub.calls.length, 0, 'refusal never reaches the bridge');

    const mismatched = await r.client.callTool({
      name: 'add_logo',
      arguments: { media_unique_id: 'id1', track_index: 1, start_frame: 90000, confirm: true },
    });
    assert.equal(mismatched.isError, true);
    assert.match(text(mismatched), /together/);
    assert.equal(stub.calls.length, 0, 'the both-or-neither check never reaches the bridge either');

    const result = structured(
      await r.client.callTool({
        name: 'add_logo',
        arguments: {
          media_unique_id: 'id "logo"',
          track_index: 3,
          corner: 'bottom-right',
          margin_pct: 4,
          width_pct: 10,
          opacity: 80,
          start_frame: 90000,
          duration_frames: 500,
          confirm: true,
        },
      }),
    );
    assert.equal(result['unique_id'], 'logo1');
    assert.equal(result['track_index'], 3);
    const code = stub.lastCode();
    assert.match(code, /local track_index = 3/);
    assert.match(code, /wanted_id = "id \\"logo\\""/);
    assert.match(code, /res:match\("\^\(%d\+\)x\(%d\+\)\$"\)/);
    assert.match(code, /target_render_w = 10 \/ 100 \* timeline_w/);
    assert.match(code, /margin_x = 4 \/ 100 \* timeline_w/);
    assert.match(code, /local corner = "bottom-right"/);
    assert.match(code, /local range_start, range_end = 90000, 90500/);
    assert.match(code, /Scaling = 2, ZoomX = zoom, ZoomY = zoom/);
    assert.match(code, /Opacity = 80/);
  } finally {
    await r.close();
  }
});

test('add_logo defaults to the whole current timeline when start_frame/duration_frames are omitted, and surfaces a missing-track refusal as isError', async () => {
  const stub = new StubBridge().reply(
    { result: { ok: false, error: 'video track 2 does not exist: the timeline has 1 video track(s); add one in Resolve first', track_count: 1 } },
  );
  const r = await rig(stub);
  try {
    const noTrack = await r.client.callTool({
      name: 'add_logo',
      arguments: { media_unique_id: 'id1', track_index: 2, confirm: true },
    });
    assert.equal(noTrack.isError, true);
    assert.match(text(noTrack), /video track 2 does not exist/);
    const code = stub.lastCode();
    assert.match(code, /local range_start, range_end = tl:GetStartFrame\(\), tl:GetEndFrame\(\)/);
  } finally {
    await r.close();
  }
});

test('add_title surfaces a timecode out of range, a locked track-1 nil, and a missing TextPlus tool as isError', async () => {
  const stub = new StubBridge().reply(
    { result: { ok: false, error: "SetCurrentTimecode returned false: timecode is out of the timeline's range or malformed", start_timecode: '01:00:00:00' } },
    { result: { ok: false, error: 'InsertFusionTitleIntoTimeline returned nil: video track 1 may be locked', style: 'Text+' } },
    { result: { ok: false, error: "no TextPlus tool found inside the inserted title's composition", unique_id: 't3', style: 'Scroll' } },
  );
  const r = await rig(stub);
  try {
    const badTc = await r.client.callTool({ name: 'add_title', arguments: { text: 'x', timecode: '00:00:00:00', confirm: true } });
    assert.equal(badTc.isError, true);
    assert.match(text(badTc), /out of the timeline's range/);

    const locked = await r.client.callTool({ name: 'add_title', arguments: { text: 'x', timecode: '01:00:00:00', confirm: true } });
    assert.equal(locked.isError, true);
    assert.match(text(locked), /video track 1 may be locked/);

    const noTool = await r.client.callTool({ name: 'add_title', arguments: { text: 'x', timecode: '01:00:00:00', style: 'Scroll', confirm: true } });
    assert.equal(noTool.isError, true);
    assert.match(text(noTool), /no TextPlus tool found/);
  } finally {
    await r.close();
  }
});

test('add_lower_third refuses without confirm, requires start_frame/duration_frames together, and builds the scratch-timeline/compound-clip Lua with the requested text/position', async () => {
  const stub = new StubBridge().reply({
    result: {
      ok: true,
      timeline: 'TL',
      track_index: 2,
      unique_id: 'lt1',
      name: 'RLB Lower Third: Jane Doe',
      media_unique_id: 'mp1',
      start: 90000,
      end: 90125,
      duration: 125,
    },
  });
  const r = await rig(stub);
  try {
    const refused = await r.client.callTool({
      name: 'add_lower_third',
      arguments: { text: 'Jane "Doe"', track_index: 2 },
    });
    assert.equal(refused.isError, true);
    assert.match(text(refused), /confirm=true/);
    assert.equal(stub.calls.length, 0, 'refusal never reaches the bridge');

    const mismatched = await r.client.callTool({
      name: 'add_lower_third',
      arguments: { text: 'Jane Doe', track_index: 2, start_frame: 90000, confirm: true },
    });
    assert.equal(mismatched.isError, true);
    assert.match(text(mismatched), /together/);
    assert.equal(stub.calls.length, 0, 'the both-or-neither check never reaches the bridge either');

    const result = structured(
      await r.client.callTool({
        name: 'add_lower_third',
        arguments: {
          text: 'Jane "Doe"\n',
          track_index: 2,
          style: 'Text+',
          x_pct: 8,
          y_pct: 15,
          opacity: 90,
          font: 'Arial Bold',
          color: { r: 1, g: 1, b: 1 },
          size: 0.08,
          start_frame: 90000,
          duration_frames: 125,
          confirm: true,
        },
      }),
    );
    assert.equal(result['unique_id'], 'lt1');
    assert.equal(result['media_unique_id'], 'mp1');
    const code = stub.lastCode();
    assert.match(code, /local scratch_name = "RLB_lt_scratch_" \.\. tl:GetUniqueId\(\)/);
    assert.match(code, /InsertFusionTitleIntoTimeline\("Text\+"\)/);
    assert.match(code, /SetInput\("StyledText", "Jane \\"Doe\\"\\n"\)/);
    assert.match(code, /SetInput\("Center", \{ 0\.08, 0\.15 \}\)/);
    assert.match(code, /SetInput\("Font", "Arial Bold"\)/);
    assert.match(code, /CreateCompoundClip\(\{ item \}/);
    assert.match(code, /local range_start, range_end = 90000, 90125/);
    assert.match(code, /CompositeMode = 0, Opacity = 90/);
  } finally {
    await r.close();
  }
});

test('add_lower_third defaults to the whole current timeline when start_frame/duration_frames are omitted, and surfaces a missing-track refusal as isError', async () => {
  const stub = new StubBridge().reply(
    { result: { ok: false, error: 'video track 2 does not exist: the timeline has 1 video track(s); add one in Resolve first', track_count: 1 } },
  );
  const r = await rig(stub);
  try {
    const noTrack = await r.client.callTool({
      name: 'add_lower_third',
      arguments: { text: 'Jane Doe', track_index: 2, confirm: true },
    });
    assert.equal(noTrack.isError, true);
    assert.match(text(noTrack), /video track 2 does not exist/);
    const code = stub.lastCode();
    assert.match(code, /local range_start, range_end = tl:GetStartFrame\(\), tl:GetEndFrame\(\)/);
  } finally {
    await r.close();
  }
});
