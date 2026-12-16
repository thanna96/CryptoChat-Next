import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canonicalJson,
  eventIdFor,
  fromBase64,
  materialKey,
  megolmContent,
  megolmIndex,
  pendingList,
  replayDecision,
  requestKind,
  storeDatabases,
  verificationState,
} from '../apps/client/src/platform/crypto/helpers.ts';

const ALICE = '@alice:example.invalid';
// Version 3, field 1 (tag 0x08) with the varint index, then filler. Synthetic bytes only.
const message = (indexBytes: number[]) =>
  Buffer.from([3, 0x08, ...indexBytes, 0x12, 2, 0xaa, 0xbb])
    .toString('base64')
    .replace(/=+$/, '');

test('SDK request types map to service routes and nothing else is sent', () => {
  assert.equal(requestKind('KeysUpload'), 'keys_upload');
  assert.equal(requestKind('KeysQuery'), 'keys_query');
  assert.equal(requestKind('KeysClaim'), 'keys_claim');
  assert.equal(requestKind('SignatureUpload'), 'signatures_upload');
  assert.equal(requestKind('ToDevice'), 'to_device');
  assert.throws(() => requestKind('RoomMessage'));
  assert.throws(() => requestKind('KeysBackup'));
  assert.throws(() => requestKind(undefined));
});

test('event IDs are stable for a message ID and refuse anything but a UUID', () => {
  const id = '0193c0de-7a2b-7c3d-8e4f-0123456789ab';
  assert.equal(eventIdFor(id), '$' + id);
  assert.equal(eventIdFor(id), eventIdFor(id));
  assert.throws(() => eventIdFor('$evil:example.invalid'));
  assert.throws(() => eventIdFor(id.toUpperCase()));
});

test('the Megolm message index is read from the wire format', () => {
  assert.equal(megolmIndex(message([0])), 0);
  assert.equal(megolmIndex(message([5])), 5);
  assert.equal(megolmIndex(message([0x96, 0x01])), 150);
  assert.throws(() => megolmIndex(Buffer.from([4, 0x08, 0]).toString('base64')));
  assert.throws(() => megolmIndex(Buffer.from([3, 0x12, 0]).toString('base64')));
  assert.throws(() => megolmIndex(Buffer.from([3, 0x08, 0x80, 0x80]).toString('base64')));
  assert.throws(() => fromBase64('not base64!'));
  assert.deepEqual([...fromBase64('AQI')], [1, 2]);
  assert.deepEqual([...fromBase64('AQI=')], [1, 2]);
});

test('only Megolm content reaches the SDK', () => {
  const content = { algorithm: 'm.megolm.v1.aes-sha2', ciphertext: message([1]), session_id: 'S' };
  assert.equal(megolmContent(content), content);
  for (const bad of [
    null,
    [],
    'text',
    { ...content, algorithm: 'm.olm.v1' },
    { ...content, session_id: '' },
    { algorithm: content.algorithm },
  ]) {
    assert.throws(() => megolmContent(bad));
  }
  assert.equal(materialKey(ALICE, megolmContent(content)), ALICE + '|S|1');
});

test('a repeat of the same envelope is allowed and anything else at that index is a replay', () => {
  const seen = { key: 'k', messageId: 'm1', digest: 'd1' };
  assert.equal(replayDecision(undefined, { messageId: 'm1', digest: 'd1' }), 'new');
  assert.equal(replayDecision(seen, { messageId: 'm1', digest: 'd1' }), 'repeat');
  assert.equal(replayDecision(seen, { messageId: 'm2', digest: 'd1' }), 'replayed');
  assert.equal(replayDecision(seen, { messageId: 'm1', digest: 'd2' }), 'replayed');
});

test('canonical JSON ignores key order', () => {
  assert.equal(
    canonicalJson({ b: 1, a: [2, { d: 3, c: 4 }] }),
    canonicalJson({ a: [2, { c: 4, d: 3 }], b: 1 }),
  );
  assert.equal(canonicalJson({ a: undefined, b: 'x' }), '{"b":"x"}');
});

test('verification state follows the SDK and needs both confirmations for done', () => {
  const base = { requestCancelled: false, requestReady: false, requestDone: false };
  const sas = { cancelled: false, done: false, presentable: true, weConfirmed: false };
  assert.equal(verificationState(base), 'requested');
  assert.equal(verificationState({ ...base, requestReady: true }), 'ready');
  assert.equal(
    verificationState({ ...base, requestReady: true, sas: { ...sas, presentable: false } }),
    'ready',
  );
  assert.equal(verificationState({ ...base, sas }), 'comparing');
  assert.equal(verificationState({ ...base, sas: { ...sas, weConfirmed: true } }), 'waiting');
  assert.equal(
    verificationState({ ...base, sas: { ...sas, weConfirmed: true, done: true } }),
    'done',
  );
  assert.equal(verificationState({ ...base, requestCancelled: true, sas }), 'cancelled');
  assert.equal(
    verificationState({ ...base, sas: { ...sas, cancelled: true, done: true } }),
    'cancelled',
  );
});

test('store deletion covers the SDK databases and the replay record', () => {
  assert.deepEqual(storeDatabases('alice-1'), [
    'alice-1::matrix-sdk-crypto',
    'alice-1::matrix-sdk-crypto-meta',
    'alice-1::cryptochat-replay',
  ]);
  assert.deepEqual(pendingList(null, 'a'), ['a']);
  assert.deepEqual(pendingList('["a"]', 'a'), ['a']);
  assert.deepEqual(pendingList('["a","b"]', undefined, 'a'), ['b']);
  assert.deepEqual(pendingList('not json', 'c'), ['c']);
  assert.deepEqual(pendingList('[1,"d"]'), ['d']);
});
