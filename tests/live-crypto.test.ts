import assert from 'node:assert/strict';
import test from 'node:test';
import {
  fromBase64,
  olmAlgorithm,
  olmContent,
  olmMessageFor,
  olmPosition,
  outgoingPositions,
  payloadText,
  pendingList,
  receivedDecision,
  receivedKey,
  requestKind,
  sentDecision,
  storeDatabases,
  verificationState,
} from '../apps/client/src/platform/crypto/helpers.ts';

const ALICE = '@alice:example.invalid';
const ROOM = '!synthetic:example.invalid';
const ID = '0193c0de-7a2b-7c3d-8e4f-0123456789ab';
const b64 = (bytes: number[]) => Buffer.from(bytes).toString('base64').replace(/=+$/, '');
const key = (fill: number) => Array.from({ length: 32 }, () => fill);
// Synthetic Olm wire bytes, laid out as in the Olm specification. No real key material.
const normal = (ratchet: number, index: number[]) => [
  3,
  0x0a,
  32,
  ...key(ratchet),
  ...(index.length ? [0x10, ...index] : []),
  0x22,
  3,
  0xaa,
  0xbb,
  0xcc,
  ...Array.from({ length: 8 }, () => 0xee),
];
const preKey = (inner: number[]) => [
  3,
  0x0a,
  32,
  ...key(1),
  0x12,
  32,
  ...key(2),
  0x1a,
  32,
  ...key(3),
  0x22,
  inner.length,
  ...inner,
];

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

test('the Olm ratchet key and chain index are read from the wire format', () => {
  const ratchet = b64(key(9));
  assert.deepEqual(olmPosition({ type: 1, body: b64(normal(9, [5])) }), {
    ratchetKey: ratchet,
    index: 5,
  });
  assert.deepEqual(olmPosition({ type: 1, body: b64(normal(9, [0x96, 0x01])) }), {
    ratchetKey: ratchet,
    index: 150,
  });
  assert.deepEqual(olmPosition({ type: 1, body: b64(normal(9, [])) }), {
    ratchetKey: ratchet,
    index: 0,
  });
  assert.deepEqual(olmPosition({ type: 0, body: b64(preKey(normal(9, [2]))) }), {
    ratchetKey: ratchet,
    index: 2,
  });
  for (const bad of [
    { type: 1 as const, body: b64([4, ...normal(9, [1]).slice(1)]) },
    {
      type: 1 as const,
      body: b64([3, 0x0a, 31, ...key(9).slice(1), 0x10, 1, ...key(0).slice(0, 8)]),
    },
    { type: 1 as const, body: b64([3, 0x0a, 40, 1, 2]) },
    { type: 1 as const, body: b64([3, 0x0b, 1, ...key(0).slice(0, 8)]) },
    { type: 0 as const, body: b64([3, 0x0a, 32, ...key(1)]) },
    { type: 1 as const, body: 'not base64!' },
  ]) {
    assert.throws(() => olmPosition(bad));
  }
  assert.deepEqual([...fromBase64('AQI')], [1, 2]);
  assert.deepEqual([...fromBase64('AQI=')], [1, 2]);
});

test('only Olm content addressed to this installation reaches the SDK', () => {
  const message = { type: 1 as const, body: b64(normal(9, [1])) };
  const content = { algorithm: olmAlgorithm, sender_key: 'S', ciphertext: { MINE: message } };
  assert.equal(olmContent(content), content);
  assert.equal(olmMessageFor(olmContent(content), 'MINE'), message);
  assert.throws(() => olmMessageFor(olmContent(content), 'OTHER'));
  assert.throws(() =>
    olmMessageFor(
      olmContent({ ...content, ciphertext: { MINE: message, OTHER: message } }),
      'MINE',
    ),
  );
  for (const bad of [
    null,
    [],
    'text',
    { ...content, algorithm: 'm.megolm.v1.aes-sha2' },
    { ...content, sender_key: '' },
    { ...content, ciphertext: null },
    { ...content, ciphertext: { MINE: { type: 2, body: 'x' } } },
    { ...content, ciphertext: { MINE: { type: 1 } } },
  ]) {
    assert.throws(() => olmContent(bad));
  }
});

test('every Olm message the SDK sends on its own is seen by the sender rule', () => {
  const content = {
    algorithm: olmAlgorithm,
    sender_key: 'S',
    ciphertext: { K: { type: 1, body: b64(normal(4, [7])) } },
  };
  const body = { messages: { [ALICE]: { DEV: content, OTHER: { plain: true } } } };
  assert.deepEqual(outgoingPositions(body), [{ ratchetKey: b64(key(4)), index: 7 }]);
  assert.deepEqual(outgoingPositions({ messages: { [ALICE]: { DEV: { plain: true } } } }), []);
  assert.deepEqual(outgoingPositions(null), []);
});

test('a chain index used again with other bytes is a rollback; the same bytes again are a retry', () => {
  assert.equal(sentDecision({}, 0, 'd0'), 'new');
  assert.equal(sentDecision({ last: 3 }, 4, 'd4'), 'new');
  assert.equal(sentDecision({ last: 3 }, 3, 'dX'), 'reused');
  assert.equal(sentDecision({ last: 3 }, 1, 'dX'), 'reused');
  assert.equal(sentDecision({ last: 3, digest: 'd3' }, 3, 'd3'), 'repeat');
  assert.equal(sentDecision({ last: 3, digest: 'd3' }, 3, 'dX'), 'reused');
});

test('a received Olm message is handled once, under one message ID', () => {
  const position = { ratchetKey: 'R', index: 2 };
  assert.equal(receivedKey('S', position), 'S|R|2');
  assert.equal(receivedDecision(undefined, 'm1'), 'new');
  assert.equal(receivedDecision('m1', 'm1'), 'consumed');
  assert.equal(receivedDecision('m1', 'm2'), 'replayed');
});

test('decrypted text counts only when bound to the sender, conversation and message ID', () => {
  const expected = { sender: ALICE, roomId: ROOM, messageId: ID };
  const raw = {
    type: 'cryptochat.message',
    sender: ALICE,
    content: { msgtype: 'm.text', body: 'Invented text', room_id: ROOM, message_id: ID },
  };
  assert.equal(payloadText(raw, expected), 'Invented text');
  for (const bad of [
    { ...raw, type: 'm.room.message' },
    { ...raw, sender: '@mallory:example.invalid' },
    { ...raw, content: { ...raw.content, room_id: '!other:example.invalid' } },
    { ...raw, content: { ...raw.content, message_id: 'another' } },
    { ...raw, content: { ...raw.content, msgtype: 'm.notice' } },
    { ...raw, content: { ...raw.content, body: 7 } },
    null,
  ]) {
    assert.equal(payloadText(bad, expected), null);
  }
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
  // A delivered event alone can end the request. That never counts as a comparison.
  assert.equal(verificationState({ ...base, requestDone: true, sas }), 'comparing');
  assert.equal(
    verificationState({ ...base, requestDone: true, sas: { ...sas, weConfirmed: true } }),
    'waiting',
  );
  assert.equal(verificationState({ ...base, requestDone: true }), 'ready');
  assert.equal(verificationState({ ...base, sas: { ...sas, done: true } }), 'comparing');
  assert.equal(verificationState({ ...base, requestCancelled: true, sas }), 'cancelled');
  assert.equal(
    verificationState({ ...base, sas: { ...sas, cancelled: true, done: true } }),
    'cancelled',
  );
});

test('store deletion covers the SDK databases, the guard and the old replay record', () => {
  assert.deepEqual(storeDatabases('alice-1'), [
    'alice-1::matrix-sdk-crypto',
    'alice-1::matrix-sdk-crypto-meta',
    'alice-1::cryptochat-guard',
    'alice-1::cryptochat-replay',
  ]);
  assert.deepEqual(pendingList(null, 'a'), ['a']);
  assert.deepEqual(pendingList('["a"]', 'a'), ['a']);
  assert.deepEqual(pendingList('["a","b"]', undefined, 'a'), ['b']);
  assert.deepEqual(pendingList('not json', 'c'), ['c']);
  assert.deepEqual(pendingList('[1,"d"]'), ['d']);
});
