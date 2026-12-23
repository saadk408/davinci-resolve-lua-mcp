import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { groupNames, Outbox } from '../src/outbox.js';
import { writeByteDir } from '../src/protocol.js';

function names(kind: string, key: string, tag: string, text: string, size = 20): string[] {
  const body = Buffer.from(text, 'utf8').toString('base64url');
  const total = Math.max(1, Math.ceil(body.length / size));
  return Array.from({ length: total }, (_, i) => `${kind}.${key}.${tag}.${total}.${i + 1}.${body.slice(i * size, (i + 1) * size)}.x`);
}

test('outbox: chunks join in sequence order, incomplete groups have no text, foreign names are ignored', () => {
  const all = names('r', 'id1', 'aaaa', 'привет, Resolve '.repeat(20));
  assert.ok(all.length > 10);
  assert.equal(groupNames([...all].reverse().concat('.DS_Store'))[0]?.text, 'привет, Resolve '.repeat(20));
  assert.equal(groupNames(all.slice(1))[0]?.text, undefined);
});

test('outbox: takeResponse prefers the live session and removes the files; stopped overrides running', async () => {
  const state = await fsp.mkdtemp(path.join(os.tmpdir(), 'rlb-out-'));
  const box = new Outbox(state);
  await box.ensure();
  const put = async (list: string[]): Promise<void> => {
    for (const n of list) await fsp.writeFile(path.join(box.dir, n), 'x');
  };
  const env = (session: string): string => JSON.stringify({ v: 1, id: 'q', session, op: 'run', ok: true, bridge: 'b', result: session });
  await put(names('r', 'q', 'old', env('old')));
  await put(names('r', 'q', 'new', env('new')));
  assert.equal((await box.takeResponse('q', 'new'))?.result, 'new');
  await box.clearResponses();
  assert.deepEqual(await fsp.readdir(box.dir), []);
  await put(names('s', 'S1', 'r', JSON.stringify({ session: 'S1', state: 'running', started: 5 })));
  assert.equal((await box.readSession())?.state, 'running');
  await put(names('s', 'S1', 'x', JSON.stringify({ session: 'S1', state: 'stopped', started: 5, stopped: 9 })));
  assert.equal((await box.readSession())?.state, 'stopped');
  await fsp.rm(state, { recursive: true });
});

test('writeByteDir: one empty file per byte, named <index>.<byte>, replacing an earlier request', async () => {
  const state = await fsp.mkdtemp(path.join(os.tmpdir(), 'rlb-in-'));
  const dir = path.join(state, 'next.d');
  await writeByteDir(dir, 'a longer first request');
  const body = 'return { s = "é" }\n';
  await writeByteDir(dir, body);
  const list = (await fsp.readdir(dir)).map((n) => n.split('.').map(Number) as [number, number]).sort((a, b) => a[0] - b[0]);
  assert.deepEqual(list.map(([i]) => i), list.map((_, i) => i));
  assert.equal(Buffer.from(list.map(([, b]) => b)).toString('utf8'), body);
  await fsp.rm(state, { recursive: true });
});
