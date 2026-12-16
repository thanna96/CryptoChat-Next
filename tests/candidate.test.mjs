import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDelivery, handle } from '../proofs/candidate/delivery.mjs';
import {
  duplicateReason,
  markerEncodings,
  materialOf,
  megolmIndex,
  reusedMaterial,
} from '../proofs/candidate/megolm.mjs';
import {
  completePass,
  longText,
  recorder,
  RUN_ERROR,
  sanitizePath,
  sanitizeUrl,
  SCENARIOS,
  utf8Length,
  verdict,
} from '../proofs/candidate/plan.mjs';
import { files, serve } from '../proofs/candidate/server.mjs';

const ALICE = '@alice:example.invalid';
const BOB = '@bob:example.invalid';
const base64 = (bytes) => Buffer.from(bytes).toString('base64').replace(/=+$/, '');

test('the Megolm message index is read from the published wire format', () => {
  assert.equal(megolmIndex(base64([3, 0x08, 0, 0x12, 1, 9])), 0);
  assert.equal(megolmIndex(base64([3, 0x08, 0xac, 0x02, 0x12, 1, 9])), 300);
  assert.equal(megolmIndex(base64([3, 0x08, 0xff, 0xff, 0xff, 0xff, 0x0f])), 2 ** 32 - 1);
  assert.throws(() => megolmIndex(base64([4, 0x08, 0])), /version 3/);
  assert.throws(() => megolmIndex(base64([3, 0x12, 0])), /index field/);
  assert.throws(() => megolmIndex(base64([3, 0x08, 0x80])), /truncated/);
  const content = {
    algorithm: 'm.megolm.v1.aes-sha2',
    session_id: 'S',
    ciphertext: base64([3, 0x08, 5]),
  };
  assert.deepEqual(materialOf(content), { sessionId: 'S', index: 5 });
  assert.throws(() => materialOf({ ...content, algorithm: 'm.olm.v1' }), /Not a Megolm/);
});

test('reuse is two ciphertexts under one session and index, not a repeated copy', () => {
  const records = [
    { sessionId: 'S', index: 0, ciphertext: 'a' },
    { sessionId: 'S', index: 0, ciphertext: 'a' },
    { sessionId: 'S', index: 1, ciphertext: 'b' },
    { sessionId: 'T', index: 1, ciphertext: 'c' },
  ];
  assert.deepEqual(reusedMaterial(records), []);
  records.push({ sessionId: 'S', index: 1, ciphertext: 'd' });
  records.push({ sessionId: 'S', index: 1, ciphertext: 'e' });
  assert.deepEqual(reusedMaterial(records), ['S#1']);
});

test('the application refuses replays, duplicates and reused indices', () => {
  const seen = new Map([['S#2', { eventId: '$1', ciphertext: 'x' }]]);
  const arriving = { eventId: '$1', sessionId: 'S', index: 2, ciphertext: 'x' };
  assert.equal(duplicateReason(seen, { ...arriving, index: 3 }), null);
  assert.equal(duplicateReason(seen, arriving), 'replayed event');
  assert.equal(
    duplicateReason(seen, { ...arriving, eventId: '$2' }),
    'duplicate under a new event ID',
  );
  assert.equal(
    duplicateReason(seen, { ...arriving, eventId: '$2', ciphertext: 'y' }),
    'message index reused',
  );
});

test('a marker is searched as UTF-8 and as UTF-16 little-endian', () => {
  const [utf8, utf16] = markerEncodings('aé');
  assert.deepEqual([...utf8], [0x61, 0xc3, 0xa9]);
  assert.deepEqual([...utf16], [0x61, 0, 0xe9, 0]);
  const stored = Buffer.concat([Buffer.from('xx'), Buffer.from('aé', 'utf16le')]);
  assert.ok(stored.includes(utf16));
  assert.ok(!stored.includes(utf8));
});

function pair() {
  const delivery = createDelivery();
  delivery.register(ALICE, 'A');
  delivery.register(BOB, 'B');
  return delivery;
}

test('to-device events stay queued until a later sync token acknowledges them', () => {
  const delivery = pair();
  delivery.sync(BOB, 'B', 0);
  const first = delivery.sync(BOB, 'B', 0);
  const send = (n) =>
    handle(delivery, {
      op: 'toDevice',
      user: ALICE,
      device: 'A',
      eventType: 'm.synthetic',
      body: { messages: { [BOB]: { B: { n } } } },
    });
  send(1);
  const pending = delivery.sync(BOB, 'B', first.next);
  assert.deepEqual(
    pending.events.map((event) => event.content.n),
    [1],
  );
  // An interrupted client presents the old token again and gets the same event.
  send(2);
  const again = delivery.sync(BOB, 'B', first.next);
  assert.deepEqual(
    again.events.map((event) => event.content.n),
    [1, 2],
  );
  const done = delivery.sync(BOB, 'B', again.next);
  assert.deepEqual(done.events, []);
  assert.equal(done.next, again.next);
  assert.throws(() => delivery.sync('@nobody:example.invalid', 'X', 0), /Unknown/);
});

test('one transaction ID stores one event and the room feed is read from a cursor', () => {
  const delivery = pair();
  const content = { algorithm: 'm.megolm.v1.aes-sha2', ciphertext: 'c', session_id: 'S' };
  const first = delivery.submit(ALICE, 'A', 'txn-1', content);
  assert.deepEqual(delivery.submit(ALICE, 'A', 'txn-1', content), {
    event_id: first.event_id,
    repeated: true,
  });
  assert.throws(
    () => delivery.submit(ALICE, 'A', 'txn-1', { ...content, ciphertext: 'other' }),
    /different content/,
  );
  assert.equal(delivery.room(ALICE, 'A', 0).events.length, 0);
  const feed = delivery.room(BOB, 'B', 0);
  assert.equal(feed.events.length, 1);
  assert.equal(feed.next, 1);
  assert.deepEqual(delivery.room(BOB, 'B', feed.next).events, []);
  assert.equal(delivery.events().length, 1);
  assert.equal(delivery.submissions.length, 3);
});

test('a dishonest relay can withhold, inject and reorder room events', () => {
  const delivery = pair();
  delivery.hooks.room = (event, target) => (target.user === BOB ? null : event);
  delivery.submit(ALICE, 'A', 't1', { n: 1 });
  delivery.hooks.room = null;
  assert.equal(delivery.room(BOB, 'B', 0).events.length, 0);
  delivery.inject(BOB, 'B', { event_id: '$late', content: { n: 2 } });
  delivery.inject(BOB, 'B', { event_id: '$late', content: { n: 2 } });
  assert.deepEqual(
    delivery.room(BOB, 'B', 0).events.map((event) => event.event_id),
    ['$late', '$late'],
  );
  assert.throws(() => handle(delivery, { op: 'unknown', user: ALICE, device: 'A' }), /Unknown/);
});

async function call(url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const outgoing = request(url, { method, headers }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () =>
        resolve({ status: response.statusCode, headers: response.headers, body: chunks.join('') }),
      );
    });
    outgoing.on('error', reject);
    outgoing.end(body);
  });
}

test('the loopback server serves a fixed file list and same-origin relay calls only', async (t) => {
  assert.deepEqual(
    [...files.keys()],
    [
      '',
      'stage.js',
      'megolm.mjs',
      'outbox.mjs',
      'matrix/index.mjs',
      'matrix/pkg/matrix_sdk_crypto_wasm_bg.js',
      'matrix/pkg/matrix_sdk_crypto_wasm_bg.wasm',
    ],
  );
  const root = await mkdtemp(join(tmpdir(), 'candidate-'));
  await mkdir(join(root, 'candidate'));
  await writeFile(join(root, 'candidate/index.html'), '<!doctype html>');
  const delivery = pair();
  const server = await serve(root, delivery, { limit: 512 });
  t.after(async () => {
    server.close();
    await rm(root, { recursive: true, force: true });
  });
  const page = await call(server.url);
  assert.equal(page.status, 200);
  assert.match(page.headers['content-security-policy'], /script-src 'self' 'wasm-unsafe-eval'/);
  assert.equal((await call(server.origin + '/index.html')).status, 403);
  assert.equal((await call(server.url + 'device.js')).status, 403);
  const post = (headers, payload) =>
    call(new URL('relay', server.url), { method: 'POST', headers, body: JSON.stringify(payload) });
  const json = { 'content-type': 'application/json', origin: server.origin };
  const sync = { op: 'sync', user: BOB, device: 'B', since: 0 };
  assert.equal((await post({ ...json, origin: 'http://127.0.0.1:1' }, sync)).status, 403);
  assert.equal((await post({ ...json, 'content-type': 'text/plain' }, sync)).status, 403);
  assert.equal((await post(json, { ...sync, padding: 'x'.repeat(600) })).status, 413);
  const answer = await post(json, sync);
  assert.equal(answer.status, 200);
  assert.deepEqual(JSON.parse(answer.body).events, []);
  const refused = await post(json, { ...sync, user: '@nobody:example.invalid' });
  assert.equal(refused.status, 409);
  assert.deepEqual(server.failures, ['sync: Unknown participant']);
});

test('a scenario passes only with checks, and a run error leaves later scenarios unverified', async () => {
  assert.equal(verdict({ checks: [] }), 'unverified');
  assert.equal(verdict({ checks: [{ label: 'x', ok: true }] }), 'pass');
  assert.equal(verdict({ checks: [{ label: 'x', ok: false }] }), 'STOP');
  assert.equal(
    verdict({
      checks: [
        { label: 'x', ok: false },
        { label: RUN_ERROR, ok: false },
      ],
    }),
    'unverified',
  );
  const run = recorder();
  await run.scenario(SCENARIOS[0], (check) => check('observed', true));
  await run.scenario(SCENARIOS[1], async () => {
    throw Error('page.evaluate: at http://127.0.0.1:4321/0a1b-2c/stage.js:1\nstack');
  });
  await run.scenario(SCENARIOS[2], (check) => check('never runs', true));
  assert.equal(
    run.results[1].checks[0].detail,
    'page.evaluate: at http://127.0.0.1:PORT/RANDOM/stage.js:1',
  );
  assert.match(run.results[2].checks[0].detail, /not run after a run error/);
  assert.deepEqual(run.results.map(verdict), ['pass', 'unverified', 'unverified']);
  assert.equal(completePass(run.results), false);

  const all = recorder();
  for (const name of SCENARIOS) await all.scenario(name, (check) => check('observed', true));
  assert.equal(completePass(all.results), true);
  assert.equal(completePass(all.results.slice(1)), false);
  all.results[5].checks.push({ label: 'later', ok: false });
  assert.equal(completePass(all.results), false);
});

test('synthetic text is long, multiline, Unicode and unique per label', () => {
  const one = longText('one');
  assert.notEqual(one, longText('two'));
  assert.ok(one.split('\n').length > 40);
  assert.ok(utf8Length(one) > 2000);
  assert.match(one, /東京/u);
  assert.match(one, /\t/);
  assert.equal(
    sanitizePath('Default/IndexedDB/http_127.0.0.1_52767.indexeddb.leveldb/000003.log'),
    'Default/IndexedDB/http_127.0.0.1_PORT.indexeddb.leveldb/000003.log',
  );
  assert.equal(
    sanitizeUrl('see http://127.0.0.1:80/abc-123/x'),
    'see http://127.0.0.1:PORT/RANDOM/x',
  );
});
