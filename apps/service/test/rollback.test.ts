/* eslint-disable @typescript-eslint/no-explicit-any */
// The rollback check: a restored older copy of a browser profile reports lower state counters
// from a new page load, and the service retires the installation as a replacement would.
import assert from 'node:assert/strict';
import test from 'node:test';
import { stateHeader } from '@cryptochat/contracts/live';
import { fromEnrollment, harness, uuid7, type Harness, type Person } from './harness.ts';

async function stated(
  h: Harness,
  person: Person,
  state: string | null,
  method = 'GET',
  path = '/me',
  body?: unknown,
) {
  const headers: Record<string, string> = { authorization: 'Bearer ' + person.session };
  if (state !== null) headers[stateHeader] = state;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(h.base + '/api' + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

const run = () => crypto.randomUUID();

async function marks(h: Harness, person: Person) {
  const { rows } = await h.service.context.db.query<{ c: string; a: string; status: string }>(
    'select state_crypto::text as c, state_app::text as a, status from installations where id = $1',
    [person.installationId],
  );
  return rows[0]!;
}

test('the service keeps the highest counters and ignores late reports from a known run', async (t) => {
  const h = await harness(t);
  const ada = await h.person('ada');
  const first = run();
  assert.equal((await stated(h, ada, `${first}:0:0`)).status, 200);
  assert.equal((await stated(h, ada, `${first}:3:2`)).status, 200);
  assert.deepEqual(await marks(h, ada), { c: '3', a: '2', status: 'active' });
  // An earlier request of the same page load that arrives late lowers nothing and refuses nothing.
  assert.equal((await stated(h, ada, `${first}:1:1`)).status, 200);
  assert.deepEqual(await marks(h, ada), { c: '3', a: '2', status: 'active' });
  // A reload reads the committed values again: equal or higher passes.
  const second = run();
  assert.equal((await stated(h, ada, `${second}:3:2`)).status, 200);
  assert.equal((await stated(h, ada, `${run()}:4:2`)).status, 200);
  assert.deepEqual(await marks(h, ada), { c: '4', a: '2', status: 'active' });
  // Calls without the header are not checked, and a malformed header is refused.
  assert.equal((await stated(h, ada, null)).status, 200);
  for (const bad of ['x', `${first}:1`, `${first}:-1:0`, `${first}:1:1:1`, `NOTAUUID:1:1`]) {
    const refused = await stated(h, ada, bad);
    assert.equal(refused.status, 400, bad);
    assert.equal(refused.body.error.code, 'invalid_request');
  }
  assert.equal((await marks(h, ada)).status, 'active');
});

test('a new page load reporting a lower counter retires the installation and resets trust', async (t) => {
  const h = await harness(t);
  const ada = await h.person('ada');
  const ben = await h.person('ben');
  const conversation = await h.connect(ada, ben);
  const live = run();
  assert.equal((await stated(h, ada, `${live}:5:7`)).status, 200);

  // Ben's message waits for Ada, then a copy of Ada's profile from before is opened.
  const id = uuid7(h.clock.now());
  const sent = await h.call('PUT', `/conversations/${conversation}/messages/${id}`, {
    session: ben.session,
    body: { ciphertext: { opaque: 'synthetic' } },
  });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));

  for (const [crypto, app] of [
    [4, 7],
    [5, 6],
  ] as const) {
    // Each lower counter alone is enough. The second case runs on a fresh installation.
    const person = crypto === 4 ? ada : await reenroll(h, 'ada');
    if (crypto !== 4) assert.equal((await stated(h, person, `${run()}:5:7`)).status, 200);
    const restored = await stated(h, person, `${run()}:${crypto}:${app}`);
    assert.equal(restored.status, 401);
    assert.equal(restored.body.error.code, 'state_rolled_back');
    assert.equal((await marks(h, person)).status, 'retired');
    // Every later call, from either copy, finds the installation retired.
    const later = await stated(h, person, `${live}:9:9`);
    assert.equal(later.body.error.code, 'installation_retired');
    assert.equal((await stated(h, person, null)).body.error.code, 'installation_retired');
  }

  // The undelivered envelope was cleared for the sender, and trust is gone on both sides.
  const benSync = await h.call('GET', '/sync', { session: ben.session });
  const update = benSync.body.updates.find((u: any) => u.messageId === id);
  assert.equal(update?.cleared, true);
  const contact = benSync.body.contacts.find((c: any) => c.conversationId === conversation);
  assert.equal(contact.canMessage, false);
  assert.equal(contact.iVerified, false);

  // Signing in again enrolls a fresh installation that starts with no marks and must verify again.
  const fresh = await reenroll(h, 'ada');
  assert.ok(fresh.generation > ada.generation);
  assert.deepEqual(await marks(h, fresh), { c: '0', a: '0', status: 'active' });
  assert.equal((await stated(h, fresh, `${run()}:0:0`)).status, 200);
  const mine = await h.call('GET', '/contacts', { session: fresh.session });
  assert.equal(mine.body[0].canMessage, false);
});

test('a retirement ends an open long-poll of the other copy', async (t) => {
  const h = await harness(t);
  const ada = await h.person('ada');
  const live = run();
  const first = await stated(h, ada, `${live}:2:2`, 'GET', '/sync');
  assert.equal(first.status, 200);
  const polling = stated(h, ada, `${live}:2:2`, 'GET', `/sync?since=${first.body.next}&wait=20`);
  // Wait until the long-poll is parked on the account before the restored copy reports.
  while (h.service.context.waiters.listenerCount(ada.accountId) === 0) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  const restored = await stated(h, ada, `${run()}:1:2`);
  assert.equal(restored.body.error.code, 'state_rolled_back');
  const ended = await polling;
  assert.equal(ended.status, 401);
  assert.equal(ended.body.error.code, 'installation_retired');
});

test('a send or a receipt carries the check, so a restored copy never gets one accepted', async (t) => {
  const h = await harness(t);
  const ada = await h.person('ada');
  const ben = await h.person('ben');
  const conversation = await h.connect(ada, ben);
  assert.equal((await stated(h, ada, `${run()}:8:3`)).status, 200);
  const id = uuid7(h.clock.now());
  const refused = await stated(
    h,
    ada,
    `${run()}:7:3`,
    'PUT',
    `/conversations/${conversation}/messages/${id}`,
    { ciphertext: { opaque: 'synthetic reused material' } },
  );
  assert.equal(refused.body.error.code, 'state_rolled_back');
  const { rows } = await h.service.context.db.query('select 1 from messages where id = $1', [id]);
  assert.equal(rows.length, 0, 'the service never stored the envelope');
});

test('only the most recent runs are remembered', async (t) => {
  const h = await harness(t);
  const ada = await h.person('ada');
  const oldest = run();
  assert.equal((await stated(h, ada, `${oldest}:1:1`)).status, 200);
  for (let i = 0; i < 32; i += 1) assert.equal((await stated(h, ada, `${run()}:1:1`)).status, 200);
  const { rows } = await h.service.context.db.query<{ n: number }>(
    'select count(*)::int as n from installation_runs where installation_id = $1',
    [ada.installationId],
  );
  assert.equal(rows[0]!.n, 32);
  // The forgotten run is treated as new, so it is checked again. Equal values still pass.
  assert.equal((await stated(h, ada, `${oldest}:1:1`)).status, 200);
});

async function reenroll(h: Harness, name: string) {
  const email = name + '@example.invalid';
  const { grant, body } = await h.signIn(email);
  const replace = body.installation
    ? {
        installationId: body.installation.installationId,
        generation: body.installation.generation,
        acknowledgeReset: true,
      }
    : undefined;
  const enrolled = await h.call('POST', '/installations', {
    body: { grant, requestId: crypto.randomUUID(), kind: 'browser', replace },
  });
  assert.equal(enrolled.status, 201, JSON.stringify(enrolled.body));
  return fromEnrollment(name, email, enrolled.body);
}
