/* eslint-disable @typescript-eslint/no-explicit-any */
// The rollback check: a restored older copy of a browser profile reports lower state counters
// from a new page load, and the service retires the installation as a replacement would.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { stateHeader } from '@cryptochat/contracts/live';
import { startCluster } from '../src/cluster.ts';
import { connect, migrate } from '../src/db.ts';
import { fromEnrollment, harness, uuid7, type Harness, type Person } from './harness.ts';
import { migrationSet, shippedMigrations } from './stack.ts';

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

test('a retirement ends every open long-poll of the installation through Waiters.poll', async (t) => {
  const h = await harness(t);
  const ada = await h.person('ada');
  const live = run();
  const first = await stated(h, ada, `${live}:2:2`, 'GET', '/sync');
  assert.equal(first.status, 200);
  const path = `/sync?since=${first.body.next}&wait=20`;
  // Two polls, the most Waiters.poll keeps waiting for one installation.
  const polls = [
    stated(h, ada, `${live}:2:2`, 'GET', path),
    stated(h, ada, `${live}:2:2`, 'GET', path),
  ];
  const waiters = h.service.context.waiters;
  while (waiters.waiting(ada.installationId) < 2) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  const restored = await stated(h, ada, `${run()}:1:2`);
  assert.equal(restored.body.error.code, 'state_rolled_back');
  for (const ended of await Promise.all(polls)) {
    assert.equal(ended.status, 401);
    assert.equal(ended.body.error.code, 'installation_retired');
  }
  assert.equal(waiters.waiting(ada.installationId), 0);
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

test('a first report that arrives late passes once a later page load named its run', async (t) => {
  const h = await harness(t);
  // A tab loads a healthy profile at 5:7 and closes while its first request is still on the way.
  // So does the one after it. The third loads the same storage, finds both runs there, names them
  // with its first report, handles a message and reports 6:8.
  const ada = await h.person('ada');
  const [closing, second, next] = [run(), run(), run()];
  assert.equal((await stated(h, ada, `${next}:5:7:${closing},${second}`)).status, 200);
  assert.equal((await stated(h, ada, `${next}:6:8`)).status, 200);
  // The held requests arrive below the marks, from page loads that never reported. They pass and
  // lower nothing.
  assert.equal((await stated(h, ada, `${closing}:5:7`)).status, 200);
  assert.equal((await stated(h, ada, `${second}:5:7:${closing}`)).status, 200);
  assert.deepEqual(await marks(h, ada), { c: '6', a: '8', status: 'active' });
  // A restored copy holds the same earlier runs. Its own run is one nobody named, so naming
  // them does not help it, and what it names is not remembered.
  const restored = await stated(h, ada, `${run()}:5:7:${closing},${second}`);
  assert.equal(restored.body.error.code, 'state_rolled_back');
  assert.equal((await marks(h, ada)).status, 'retired');

  // Without a name, as when the profile could not record the run, the check still fails closed.
  const dan = await h.person('dan');
  const quiet = run();
  assert.equal((await stated(h, dan, `${run()}:6:8`)).status, 200);
  assert.equal((await stated(h, dan, `${quiet}:5:7`)).body.error.code, 'state_rolled_back');

  // At most eight, and only identifiers.
  const eve = await h.person('eve');
  const names = (count: number) => Array.from({ length: count }, run).join(',');
  assert.equal((await stated(h, eve, `${run()}:1:1:${names(8)}`)).status, 200);
  for (const bad of [names(9), '', 'x', `${run()},`]) {
    assert.equal((await stated(h, eve, `${run()}:1:1:${bad}`)).status, 400, bad);
  }

  // The window is the first request only. Once one request of a page load has arrived, its
  // delayed requests pass, however far another tab has moved the marks since.
  const bea = await h.person('bea');
  const [early, later] = [run(), run()];
  assert.equal((await stated(h, bea, `${early}:5:7`)).status, 200);
  assert.equal((await stated(h, bea, `${later}:5:7`)).status, 200);
  assert.equal((await stated(h, bea, `${later}:6:8`)).status, 200);
  assert.equal((await stated(h, bea, `${early}:5:7`)).status, 200);
  assert.deepEqual(await marks(h, bea), { c: '6', a: '8', status: 'active' });

  // A held first request passes as long as nothing advanced in between.
  const cyn = await h.person('cyn');
  const [slow, quick] = [run(), run()];
  assert.equal((await stated(h, cyn, `${quick}:5:7`)).status, 200);
  assert.equal((await stated(h, cyn, `${slow}:5:7`)).status, 200);
  assert.deepEqual(await marks(h, cyn), { c: '5', a: '7', status: 'active' });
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

test('a database that took 010 before 009 applies 009 afterwards and keeps working', async (t) => {
  const root = mkdtempSync('/tmp/cryptochat-test-');
  const cluster = startCluster(join(root, 'data'), { log: join(root, 'server.log') });
  const db = connect(cluster.socket);
  t.after(async () => {
    await db.end();
    cluster.stop();
    rmSync(root, { recursive: true, force: true });
  });
  const shipped = shippedMigrations();
  const withoutMarks = shipped.filter((name) => !name.startsWith('009'));
  assert.ok(withoutMarks.some((name) => name.startsWith('010')));
  assert.deepEqual(await migrate(db, migrationSet(root, withoutMarks)), withoutMarks);
  assert.deepEqual(
    await migrate(db, migrationSet(root, shipped)),
    shipped.filter((name) => name.startsWith('009')),
  );
  const { rows } = await db.query<{ name: string }>(
    `select column_name as name from information_schema.columns
     where table_name = 'installations' and column_name like 'state_%' order by 1`,
  );
  assert.deepEqual(
    rows.map((row) => row.name),
    ['state_app', 'state_crypto'],
  );
  assert.ok(
    (await db.query("select 1 from pg_tables where tablename = 'installation_runs'")).rowCount,
  );
  assert.deepEqual(await migrate(db, migrationSet(root, shipped)), []);
});

test('the development origins may send the state header to the API', async (t) => {
  const h = await harness(t);
  for (const origin of ['http://localhost:8081', 'http://127.0.0.1:8081']) {
    const preflight = await fetch(h.base + '/api/me', {
      method: 'OPTIONS',
      headers: {
        origin,
        'access-control-request-method': 'GET',
        'access-control-request-headers': `authorization, ${stateHeader}`,
      },
    });
    await preflight.arrayBuffer();
    assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
    const allowed = (preflight.headers.get('access-control-allow-headers') ?? '')
      .toLowerCase()
      .split(/,\s*/);
    assert.ok(allowed.includes(stateHeader), allowed.join(','));
  }
  // Another origin gets nothing.
  const other = await fetch(h.base + '/api/me', {
    method: 'OPTIONS',
    headers: { origin: 'http://elsewhere.example.invalid', 'access-control-request-method': 'GET' },
  });
  await other.arrayBuffer();
  assert.equal(other.headers.get('access-control-allow-origin'), null);
});

test('only the authenticated installation can retire itself, and open routes ignore the header', async (t) => {
  const h = await harness(t);
  const ada = await h.person('ada');
  const ben = await h.person('ben');
  assert.equal((await stated(h, ada, `${run()}:9:9`)).status, 200);
  const lower = `${run()}:0:0`;

  // No session, a made-up session and an open route: refused or unchecked, nothing changes.
  for (const authorization of [undefined, 'Bearer not-a-session']) {
    const response = await fetch(h.base + '/api/me', {
      headers: { ...(authorization ? { authorization } : {}), [stateHeader]: lower },
    });
    await response.arrayBuffer();
    assert.equal(response.status, 401);
  }
  const health = await fetch(h.base + '/api/health', { headers: { [stateHeader]: lower } });
  await health.arrayBuffer();
  assert.equal(health.status, 200);
  assert.deepEqual(await marks(h, ada), { c: '9', a: '9', status: 'active' });

  // Another person's lower report touches only their own installation.
  assert.equal((await stated(h, ben, `${run()}:2:2`)).status, 200);
  assert.equal((await stated(h, ben, lower)).body.error.code, 'state_rolled_back');
  assert.equal((await marks(h, ben)).status, 'retired');
  assert.deepEqual(await marks(h, ada), { c: '9', a: '9', status: 'active' });
  assert.equal((await stated(h, ada, `${run()}:9:9`)).status, 200);
});
