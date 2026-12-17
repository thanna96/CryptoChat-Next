import assert from 'node:assert/strict';
import { test } from 'node:test';
import { maxPollsPerInstallation } from '../src/context.ts';
import { harness, type Harness, type Person } from './harness.ts';

function poll(h: Harness, person: Person, since: string, aborts: AbortController[]) {
  const abort = new AbortController();
  aborts.push(abort);
  const started = Date.now();
  return fetch(`${h.base}/api/sync?since=${since}&wait=25`, {
    headers: { authorization: 'Bearer ' + person.session },
    signal: abort.signal,
  }).then(
    async (response) => ({
      status: response.status,
      ms: Date.now() - started,
      body: await response.json(),
    }),
    () => null,
  );
}

const waitFor = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.ok(check());
};

test('one installation holds at most two long polls, and the newest keeps waiting', async (t) => {
  const h = await harness(t);
  const alice = await h.person('alice_polls');
  const bob = await h.person('bob_polls');
  const aborts: AbortController[] = [];
  t.after(() => aborts.forEach((a) => a.abort()));
  const waiters = h.service.context.waiters;
  const since = (await h.call('GET', '/sync', { session: alice.session })).body.next as string;
  const bobSince = (await h.call('GET', '/sync', { session: bob.session })).body.next as string;

  // A reload overlaps the old page's poll with the new one: both may wait.
  const seen: { first?: Awaited<ReturnType<typeof poll>> } = {};
  void poll(h, alice, since, aborts).then((r) => (seen.first = r));
  await waitFor(() => waiters.waiting(alice.installationId) === 1);
  void poll(h, alice, since, aborts);
  await waitFor(() => waiters.waiting(alice.installationId) === maxPollsPerInstallation);
  void poll(h, bob, bobSince, aborts);
  await waitFor(() => waiters.waiting(bob.installationId) === 1);
  assert.ok(seen.first === undefined, 'the first poll is still waiting');

  // A third poll answers the oldest at once with an ordinary, empty sync.
  void poll(h, alice, since, aborts);
  await waitFor(() => seen.first !== undefined);
  // The callback above set it, which the type checker cannot see.
  const answered = seen.first as unknown as Awaited<ReturnType<typeof poll>>;
  assert.equal(answered?.status, 200);
  assert.equal(answered?.body.next, since);
  assert.ok(answered!.ms < 5000);
  assert.equal(waiters.waiting(alice.installationId), maxPollsPerInstallation);
  // Another person's poll is untouched.
  assert.equal(waiters.waiting(bob.installationId), 1);

  for (const abort of aborts) abort.abort();
  await waitFor(() => waiters.waiting(alice.installationId) === 0);
  await waitFor(() => waiters.waiting(bob.installationId) === 0);
});
