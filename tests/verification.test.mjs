import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createOutbox, holdReason } from '../proofs/verification/outbox.mjs';
import { createRelay, qrFields, replaceBytes } from '../proofs/verification/relay.mjs';
import { sameAccountScenarios } from '../proofs/verification/same-account.mjs';
import { completePass, rejectionReason, scenarios } from '../proofs/verification/scenarios.mjs';
import { serve } from '../proofs/verification/server.mjs';

const ALICE = '@alice:example.invalid';
const BOB = '@bob:example.invalid';
const verified = { masterKey: 'K1', verified: true, violation: false };

test('a queued send needs a verified, unchanged identity and is never retargeted', () => {
  assert.equal(holdReason({ queuedMasterKey: 'K1', identity: undefined }), 'no published identity');
  assert.equal(
    holdReason({ queuedMasterKey: null, identity: verified }),
    'queued without an identity',
  );
  assert.equal(
    holdReason({ queuedMasterKey: 'K1', identity: { ...verified, verified: false } }),
    'identity not verified',
  );
  assert.equal(
    holdReason({ queuedMasterKey: 'K1', identity: { ...verified, violation: true } }),
    'verified identity changed',
  );
  assert.equal(holdReason({ queuedMasterKey: 'K1', identity: verified }), null);

  const outbox = createOutbox();
  const item = outbox.queue({ user: BOB }, 'synthetic', 'K1');
  assert.equal(
    outbox.decide(item, { ...verified, masterKey: 'K2' }),
    'identity changed after queueing',
  );
  assert.equal(item.state, 'needs confirmation');
  assert.equal(outbox.decide(item, verified), 'needs confirmation');
});

function relayWithDevices() {
  const relay = createRelay();
  for (const [user, device] of [
    [ALICE, 'A'],
    [BOB, 'B'],
  ]) {
    relay.register(user, device);
    relay.keysUpload(
      { user, device },
      {
        device_keys: { user_id: user, device_id: device, keys: {}, signatures: {} },
        one_time_keys: { 'signed_curve25519:1': { key: 'one' } },
        fallback_keys: { 'signed_curve25519:2': { key: 'fallback', fallback: true } },
      },
    );
  }
  return relay;
}

test('the relay only stores material that describes its sender', () => {
  const relay = relayWithDevices();
  assert.throws(
    () =>
      relay.keysUpload(
        { user: ALICE, device: 'A' },
        { device_keys: { user_id: BOB, device_id: 'B', keys: {} } },
      ),
    /uploading device/,
  );
  assert.throws(
    () => relay.signingKeysUpload({ user: ALICE, device: 'A' }, { master_key: { user_id: BOB } }),
    /sender/,
  );
});

test('another user’s endorsement is returned only to the signer', () => {
  const relay = relayWithDevices();
  const master = { user_id: BOB, usage: ['master'], keys: { 'ed25519:M': 'M' }, signatures: {} };
  relay.signingKeysUpload({ user: BOB, device: 'B' }, { master_key: master });
  relay.signaturesUpload(
    { user: ALICE, device: 'A' },
    { [BOB]: { M: { ...master, signatures: { [ALICE]: { 'ed25519:U': 'endorsed' } } } } },
  );
  const query = { device_keys: { [BOB]: [] } };
  const forAlice = relay.keysQuery({ user: ALICE, device: 'A' }, query);
  const forBob = relay.keysQuery({ user: BOB, device: 'B' }, query);
  assert.equal(forAlice.master_keys[BOB].signatures[ALICE]['ed25519:U'], 'endorsed');
  assert.equal(forBob.master_keys[BOB].signatures[ALICE], undefined);
  assert.equal(forAlice.user_signing_keys[BOB], undefined);
});

test('claims use one-time keys before the fallback and to-device hooks can rewrite or drop', () => {
  const relay = relayWithDevices();
  const claim = () =>
    relay.keysClaim({ user: ALICE, device: 'A' }, { one_time_keys: { [BOB]: { B: 'x' } } })
      .one_time_keys[BOB].B;
  assert.deepEqual(claim(), { 'signed_curve25519:1': { key: 'one' } });
  assert.deepEqual(claim(), { 'signed_curve25519:2': { key: 'fallback', fallback: true } });

  relay.sync(BOB, 'B');
  relay.hooks.toDevice = (event) => (event.content.n === 2 ? null : { ...event, tampered: true });
  for (const n of [1, 2]) {
    relay.toDevice({ user: ALICE, device: 'A' }, 'm.synthetic', {
      messages: { [BOB]: { '*': { n } } },
    });
  }
  const { events } = relay.sync(BOB, 'B');
  assert.deepEqual(events, [
    { sender: ALICE, type: 'm.synthetic', content: { n: 1 }, tampered: true },
  ]);
  assert.deepEqual(
    relay.log.map((entry) => entry.dropped),
    [false, true],
  );
  relay.sync(ALICE, 'A');
  assert.equal(relay.pending(), false);
});

test('QR fields follow the published layout and tampering copies the payload', () => {
  const flow = new TextEncoder().encode('flow');
  const bytes = new Uint8ClampedArray([
    ...new TextEncoder().encode('MATRIX'),
    2,
    0,
    0,
    flow.length,
    ...flow,
    ...new Array(64).fill(7),
    ...new Array(8).fill(9),
  ]);
  const fields = qrFields(bytes);
  assert.deepEqual(
    { ...fields },
    { version: 2, mode: 0, flowId: 'flow', first: 14, second: 46, secret: 78 },
  );
  const changed = replaceBytes(bytes, fields.second, new Array(32).fill(1));
  assert.equal(changed[fields.second], 1);
  assert.equal(bytes[fields.second], 7);
  assert.throws(() => qrFields(new Uint8ClampedArray(20)), /Not a Matrix/);
});

async function call(url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const outgoing = request(url, { method, headers }, (response) => {
      response.resume();
      response.on('end', () => resolve(response));
    });
    outgoing.on('error', reject);
    outgoing.end(body);
  });
}

test('the loopback server serves a fixed list and accepts one same-origin result', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'verification-'));
  await mkdir(join(root, 'verification'));
  await writeFile(join(root, 'verification/index.html'), '<!doctype html>');
  const server = await serve(root, { limit: 64 });
  t.after(async () => {
    server.close();
    await rm(root, { recursive: true, force: true });
  });
  assert.equal(server.progress(), 'no page request');
  assert.equal((await call(server.url + 'ready')).statusCode, 200);
  assert.equal(server.progress(), 'served readiness page');
  assert.equal((await call(server.url + 'ready.js')).statusCode, 200);
  assert.equal(await server.ready, true);
  const page = await call(server.url);
  assert.equal(server.progress(), 'served verification/index.html');
  assert.equal(page.statusCode, 200);
  assert.match(page.headers['content-security-policy'], /script-src 'self' 'wasm-unsafe-eval'/);
  assert.equal((await call(server.origin + '/index.html')).statusCode, 403);
  assert.equal((await call(server.url + '../verification/index.html')).statusCode, 403);
  const post = (headers, body = '{"ok":true}') =>
    call(new URL('result', server.url), { method: 'POST', headers, body });
  const json = { 'content-type': 'application/json' };
  assert.equal((await post({ ...json, origin: 'http://127.0.0.1:1' })).statusCode, 403);
  assert.equal((await post({ ...json, origin: server.origin }, 'x'.repeat(65))).statusCode, 413);
  assert.equal((await post({ ...json, origin: server.origin })).statusCode, 204);
  assert.deepEqual(await server.result, { ok: true });
  assert.equal(server.progress(), 'received result');
  assert.equal((await post({ ...json, origin: server.origin })).statusCode, 403);
});

test('only the expected SDK refusal counts as a rejection', () => {
  assert.equal(
    rejectionReason(
      new Error("The keys that are being verified didn't match (expected A, found B)"),
    ),
    'QR key mismatch',
  );
  assert.equal(
    rejectionReason(
      new Error(
        'encryption failed due to an error collecting the recipient devices: one or more verified users have unsigned devices',
      ),
    ),
    'unsigned device',
  );
  assert.equal(rejectionReason(new Error('relay failed')), undefined);
  assert.equal(rejectionReason(new TypeError('missing device')), undefined);
});

test('a passing result requires every scenario and nonempty passing observations', () => {
  const results = Object.keys(scenarios).map((name) => ({
    name,
    passed: true,
    checks: [{ ok: true }],
  }));
  assert.equal(completePass(results), true);
  const companion = Object.keys(sameAccountScenarios).map((name) => ({ ...results[0], name }));
  assert.equal(completePass(companion, sameAccountScenarios), true);
  assert.equal(completePass(companion.slice(1), sameAccountScenarios), false);
  assert.equal(completePass(companion), false);
  assert.equal(completePass(results, sameAccountScenarios), false);
  assert.equal(completePass([]), false);
  assert.equal(completePass(results.slice(1)), false);
  const replaceFirst = (entry) => completePass([{ ...results[0], ...entry }, ...results.slice(1)]);
  assert.equal(replaceFirst({ name: results[1].name }), false);
  assert.equal(replaceFirst({ passed: false }), false);
  assert.equal(replaceFirst({ checks: [] }), false);
  assert.equal(replaceFirst({ checks: [{ ok: false }] }), false);
});
