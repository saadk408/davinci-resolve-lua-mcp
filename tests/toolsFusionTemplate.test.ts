// Phase 6 (apply_fusion_template): generic external Fusion composition import, through the same rig
// as tools.test.ts (tests/helpers/rig.ts), kept in its own file per the split-by-domain convention.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rig, StubBridge, structured, text } from './helpers/rig.js';

test('apply_fusion_template refuses without confirm, finds the item by unique_id and sends the comp_path', async () => {
  const stub = new StubBridge().reply({
    result: { ok: true, timeline: 'TL', unique_id: 'item1', comp_path: '/kit/end_card.comp', comp_count: 1, comp_names: ['Composition 1'] },
  });
  const r = await rig(stub);
  try {
    const refused = await r.client.callTool({
      name: 'apply_fusion_template',
      arguments: { unique_id: 'item1', comp_path: '/kit/end_card.comp' },
    });
    assert.equal(refused.isError, true);
    assert.match(text(refused), /confirm=true/);
    assert.equal(stub.calls.length, 0, 'refusal never reaches the bridge');

    const result = structured(
      await r.client.callTool({
        name: 'apply_fusion_template',
        arguments: { unique_id: 'item "1"', comp_path: '/kit/end "card".comp', confirm: true },
      }),
    );
    assert.deepEqual(result, { timeline: 'TL', unique_id: 'item1', comp_path: '/kit/end_card.comp', comp_count: 1, comp_names: ['Composition 1'] });
    const code = stub.lastCode();
    assert.match(code, /local wanted_id = "item \\"1\\""/);
    assert.match(code, /local comp_path = "\/kit\/end \\"card\\"\.comp"/);
    assert.match(code, /find_timeline_item\(wanted_id\)/);
    assert.match(code, /item:ImportFusionComp\(comp_path\)/);
  } finally {
    await r.close();
  }
});

test('apply_fusion_template surfaces a missing item or a bad/unparseable comp_path as isError', async () => {
  const stub = new StubBridge().reply(
    { result: { ok: false, error: 'timeline item not found by unique_id: missing-id' } },
    {
      result: {
        ok: false,
        error: 'ImportFusionComp returned nil: comp_path may not be a valid Fusion composition file, or the path is wrong',
        unique_id: 'item1',
        comp_path: '/kit/bad.comp',
      },
    },
  );
  const r = await rig(stub);
  try {
    const missing = await r.client.callTool({
      name: 'apply_fusion_template',
      arguments: { unique_id: 'missing-id', comp_path: '/kit/end_card.comp', confirm: true },
    });
    assert.equal(missing.isError, true);
    assert.match(text(missing), /not found by unique_id/);

    const badComp = await r.client.callTool({
      name: 'apply_fusion_template',
      arguments: { unique_id: 'item1', comp_path: '/kit/bad.comp', confirm: true },
    });
    assert.equal(badComp.isError, true);
    assert.match(text(badComp), /may not be a valid Fusion composition file/);
  } finally {
    await r.close();
  }
});
