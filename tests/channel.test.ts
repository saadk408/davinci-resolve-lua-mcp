import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeHex, extractChannelBody, extractNoteHex, parseEnvelopeField, parseSessionField } from '../src/channel.js';
import { hex, renderOtio } from './helpers/fakeBridge.js';

const ENVELOPE = { v: 1, id: 'abc', session: 's1', op: 'run', ok: true, ms: 3, prints: [], result: { a: 1 }, bridge: 'resolve_mcp_bridge v0.4.0' };
const SESSION = { v: 1, session: 's1', pid: 12, started: 1, state: 'running', bridge: 'b', state_dir: '/x', state_dir_source: 'stamp' };

test('extractNoteHex finds the RLBSIG marker among others and ignores a child track with the same name', () => {
  const note = hex(JSON.stringify({ session: SESSION, resp: ENVELOPE }));
  const doc = JSON.parse(renderOtio(note)) as { tracks: { markers: unknown[]; children: unknown[] } };
  // A decoy marker on the Stack, and a same-named marker buried in a child track: only the real one counts.
  doc.tracks.markers.unshift({ OTIO_SCHEMA: 'Marker.2', metadata: {}, name: 'NotIt' });
  doc.tracks.children.push({ OTIO_SCHEMA: 'Track.1', markers: [{ OTIO_SCHEMA: 'Marker.2', metadata: { Resolve_OTIO: { Note: 'decoy' } }, name: 'RLBSIG' }] });
  assert.equal(extractNoteHex(JSON.stringify(doc)), note);
  assert.equal(extractNoteHex(renderOtio(undefined)), undefined, 'no marker at all: the normal pre-start state');
});

test('extractChannelBody decodes the combined body, and is {} when there is no marker yet', () => {
  const note = hex(JSON.stringify({ session: SESSION, resp: ENVELOPE }));
  const body = extractChannelBody(renderOtio(note));
  assert.deepEqual(body.sessionRaw, SESSION);
  assert.deepEqual(body.respRaw, ENVELOPE);
  assert.deepEqual(extractChannelBody(renderOtio(undefined)), {});
  assert.throws(() => extractChannelBody(renderOtio(hex('{"session":'))), /not valid JSON/);
  assert.throws(() => extractChannelBody(renderOtio('zz')), /non-hex/);
  assert.throws(() => extractChannelBody('not json at all'), /channel file is not valid JSON/);
});

test('decodeHex rejects odd length and non-hex, and decodes UTF-8', () => {
  assert.equal(decodeHex(hex('é日本 "q"')), 'é日本 "q"');
  assert.equal(decodeHex(''), '');
  assert.throws(() => decodeHex('abc'), /odd length/);
  assert.throws(() => decodeHex('zz'), /non-hex/);
});

test('parseEnvelopeField validates the envelope and normalises result', () => {
  const env = parseEnvelopeField(ENVELOPE);
  assert.equal(env.ok, true);
  assert.deepEqual(env.result, { a: 1 });
  const tableError = parseEnvelopeField({ ...ENVELOPE, ok: false, error: { code: 1 }, result: null });
  assert.deepEqual(tableError.error, { code: 1 });
  assert.equal(tableError.result, null);
  const noResult = parseEnvelopeField({ v: 1, id: 'x', session: '', op: '', ok: false, error: 'boom', bridge: 'b' });
  assert.equal(noResult.result, null);
  assert.throws(() => parseEnvelopeField({ v: 2, id: 'x', session: '', op: '', ok: true, bridge: 'b' }), /malformed/);
  assert.throws(() => parseEnvelopeField({ v: 1, id: 'x' }), /malformed/);
  assert.throws(() => parseEnvelopeField([1, 2]), /malformed/);
  assert.throws(() => parseEnvelopeField(undefined), /malformed/);
});

test('parseSessionField accepts the bridge record, its error variant, and undefined/null as unset', () => {
  const s = parseSessionField(SESSION);
  assert.equal(s?.state, 'running');
  assert.equal(s?.pid, 12);
  const e = parseSessionField({ v: 1, session: 'abc', pid: 12, started: 1, state: 'error', error: 'no state directory' });
  assert.equal(e?.error, 'no state directory');
  assert.equal(parseSessionField(undefined), undefined);
  assert.equal(parseSessionField(null), undefined);
  assert.throws(() => parseSessionField({ session: 'abc', state: 'weird' }), /malformed/);
});
