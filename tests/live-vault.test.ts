// The passphrase protection of stored records, with Node's WebCrypto. Invented text only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createApi } from '../apps/client/src/live/api.ts';
import { LiveEngine, notices } from '../apps/client/src/live/engine.ts';
import { idleLockMs, idleTooLong } from '../apps/client/src/live/idle.ts';
import {
  createVault,
  openVault,
  passphraseProblem,
  passphraseRounds,
} from '../apps/client/src/live/vault.ts';
import { fakeCrypto, fakeFetch, memoryKv, memoryVault, memoryWipe } from './live-client-fakes.ts';

const passphrase = 'synthetic copper lantern';
const rounds = 1000;

test('records open only with the passphrase and hide their names', async () => {
  const { header, keys } = await createVault(passphrase, 'cryptochat-i1', rounds);
  const value = { text: 'Synthetic note 東京', at: 5 };
  const place = await keys.place('msg:m1');
  const record = await keys.seal('msg:m1', value);
  const stored = Buffer.concat([record.iv, record.data]).toString('latin1') + place;
  for (const hidden of ['Synthetic', 'msg:m1']) assert.ok(!stored.includes(hidden));

  const again = await openVault(header, passphrase);
  assert.ok(again);
  assert.equal(await again.place('msg:m1'), place);
  assert.deepEqual(await again.unseal(place, record), { name: 'msg:m1', value });
  assert.deepEqual(again.storeKey, keys.storeKey);
  assert.equal(keys.storeKey.length, 32);
  assert.equal(await openVault(header, passphrase + ' '), null);
  assert.equal(await openVault(header, ''), null);

  // The same letters composed differently are the same passphrase.
  const accented = await createVault('caf\u00e9 synthetic lantern', 'x', rounds);
  assert.ok(await openVault(accented.header, 'cafe\u0301 synthetic lantern'));
});

test('a changed or moved record and a changed header are refused', async () => {
  const { header, keys } = await createVault(passphrase, 'cryptochat-i1', rounds);
  const record = await keys.seal('msg:m1', 'Synthetic note');
  const place = await keys.place('msg:m1');
  await assert.rejects(async () => keys.unseal(await keys.place('msg:m2'), record));
  const data = record.data.slice();
  data[0]! ^= 1;
  await assert.rejects(() => keys.unseal(place, { ...record, data }));
  assert.equal(await openVault({ ...header, storeName: 'cryptochat-other' }, passphrase), null);
  assert.equal(await openVault({ ...header, rounds: 1 }, passphrase), null);
  const wrapped = header.wrapped.slice();
  wrapped[3]! ^= 1;
  assert.equal(await openVault({ ...header, wrapped }, passphrase), null);
});

test('every vault and every write is fresh, and one key serves one use', async () => {
  const one = await createVault(passphrase, 'cryptochat-i1', rounds);
  const two = await createVault(passphrase, 'cryptochat-i1', rounds);
  assert.notDeepEqual(one.header.salt, two.header.salt);
  assert.notDeepEqual(one.keys.storeKey, two.keys.storeKey);
  assert.notEqual(await one.keys.place('account'), await two.keys.place('account'));
  const [a, b] = [await one.keys.seal('k', 'same'), await one.keys.seal('k', 'same')];
  assert.notDeepEqual(a.iv, b.iv);
  assert.notDeepEqual(a.data, b.data);
  assert.ok(passphraseRounds >= 600_000);
});

test('a weak passphrase is refused with a reason', () => {
  assert.match(passphraseProblem('short one')!, /at least 12/);
  assert.match(passphraseProblem('abababababababab')!, /repeats/);
  assert.match(passphraseProblem('test_ada12345', 'test_ada')!, /username/);
  assert.match(passphraseProblem('             a')!, /at least 12/);
  assert.equal(passphraseProblem(passphrase, 'test_ada'), null);
});

const account = {
  session: 'session-1',
  accountId: 'a1',
  username: 'test_ada',
  installation: { installationId: 'i1', kind: 'browser' as const, generation: 1, enrolledAt: 1 },
  cryptoUserId: '@a1:example.invalid',
  cryptoDeviceId: 'D1',
  storeName: 'cryptochat-i1',
};
const turn = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};

function build(vault: ReturnType<typeof memoryVault>, kv = memoryKv()) {
  const http = fakeFetch(({ path }) => (path === '/logout' ? { status: 204 } : undefined));
  const port = fakeCrypto();
  const wipe = memoryWipe();
  let reloads = 0;
  const live = new LiveEngine({
    api: (session, state) => createApi({ base: '/api', session, state, fetch: http.fetch }),
    kv,
    vault,
    port,
    wipe,
    reload: () => void (reloads += 1),
    setTimer: () => 0,
    clearTimer: () => {},
  });
  return { live, kv, http, port, wipe, reloads: () => reloads };
}

test('a locked profile reads nothing and calls nothing until the passphrase is right', async () => {
  const kv = memoryKv();
  await kv.set('account', account);
  const { live, http, port } = build(memoryVault({ state: 'locked', passphrase }), kv);
  await live.start();
  assert.equal(live.getState().phase, 'locked');
  assert.equal(live.getState().account, null);
  assert.equal(await live.unlock('synthetic wrong guess'), false);
  assert.equal(live.getState().phase, 'locked');
  assert.equal(http.calls.length, 0);
  assert.equal(port.session, null);
  assert.equal(await live.unlock(passphrase), true);
  await turn();
  assert.equal(live.getState().phase, 'ready');
  assert.equal(live.getState().account?.username, 'test_ada');
  assert.ok(port.session);
  live.stop();
});

test('an empty profile goes to sign-in without touching the closed store', async () => {
  const kv = memoryKv();
  kv.get = async () => {
    throw new Error('Local storage is locked.');
  };
  const { live } = build(memoryVault({ state: 'empty' }), kv);
  await live.start();
  assert.equal(live.getState().phase, 'signed-out');
});

test('a forgotten passphrase removes the crypto store by the name kept in clear', async () => {
  const kv = memoryKv();
  await kv.set('account', account);
  const { live, port, wipe, reloads } = build(memoryVault({ state: 'locked', passphrase }), kv);
  await live.start();
  await live.forgetPassphrase();
  assert.equal(kv.data.size, 0);
  assert.deepEqual(port.destroyed, ['cryptochat-i1']);
  assert.equal(wipe.get()?.notice, notices.forgotten);
  assert.equal(reloads(), 1);
});

test('readable records of an earlier build are signed out and removed, never shown', async () => {
  const kv = memoryKv();
  await kv.set('account', account);
  await kv.set('msg:m1', { id: 'm1', text: 'Synthetic old note' });
  const { live, http, port, wipe, reloads } = build(memoryVault({ state: 'unprotected' }), kv);
  await live.start();
  assert.deepEqual(
    http.calls.map((call) => [call.path, call.headers?.Authorization]),
    [['/logout', 'Bearer old-session']],
  );
  assert.deepEqual(port.destroyed, ['cryptochat-old']);
  assert.equal(kv.data.size, 0);
  assert.equal(wipe.get()?.notice, notices.unprotected);
  assert.deepEqual(live.getState().messages, {});
  assert.equal(reloads(), 1);
});

test('locking hides the app at once and reloads only after pending writes', async () => {
  const kv = memoryKv();
  await kv.set('account', account);
  const { live, reloads } = build(memoryVault(), kv);
  await live.start();
  await turn();
  const locked = live.lock();
  assert.equal(live.getState().locking, true);
  assert.equal(reloads(), 0);
  await live.lock();
  await locked;
  assert.equal(reloads(), 1);
  assert.ok(kv.data.has('account'), 'locking removes nothing');
});

test('the idle limit counts sleep and a clock set back', () => {
  assert.equal(idleTooLong(1000, 1000 + idleLockMs - 1), false);
  assert.equal(idleTooLong(1000, 1000 + idleLockMs), true);
  assert.equal(idleTooLong(1000, 999), true);
});
