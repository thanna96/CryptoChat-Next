// A deleted account's username is held for everyone for usernameHoldSeconds, answered exactly as
// a taken name, and stored only as a keyed hash with its end.
import assert from 'node:assert/strict';
import test from 'node:test';
import { purgeUsernameHolds } from '../src/accounts.ts';
import { usernameHoldSeconds } from '../src/context.ts';
import { harness, type Harness, type Person } from './harness.ts';

const remove = async (h: Harness, p: Person) =>
  assert.equal((await h.call('DELETE', '/account', { session: p.session })).status, 204);

const claim = async (h: Harness, email: string, username: string) => {
  const { grant } = await h.signIn(email);
  return h.call('POST', '/account', { body: { grant, username } });
};

const holds = async (h: Harness) =>
  (await h.service.context.db.query('select * from username_holds')).rows as {
    name_hash: string;
    until: number;
  }[];

test('a deleted username is held for everyone and answers exactly as a taken one', async (t) => {
  const h = await harness(t);
  const ada = await h.person('ada_hold');
  await h.person('bea_live');
  const cyd = await h.person('cyd_look');
  const deletedAt = h.clock.now();
  await remove(h, ada);

  const held = await claim(h, 'eve@example.invalid', 'ada_hold');
  const taken = await claim(h, 'fay@example.invalid', 'bea_live');
  assert.equal(held.status, taken.status);
  assert.deepEqual(held.body, taken.body);
  assert.equal(held.body.error.code, 'username_taken');
  // The same address gets a new, empty account and cannot take the name back either.
  const same = await claim(h, ada.email, 'ada_hold');
  assert.deepEqual(same.body, taken.body);

  // Lookups and requests answer as for a name nobody has.
  const lookup = await h.call('GET', '/users/ada_hold', { session: cyd.session });
  const nobody = await h.call('GET', '/users/nobody_here', { session: cyd.session });
  assert.deepEqual([lookup.status, lookup.body], [nobody.status, nobody.body]);
  const asked = await h.call('POST', '/contacts', {
    session: cyd.session,
    body: { username: 'ada_hold' },
  });
  assert.equal(asked.body.error.code, 'not_found');

  // One second before the end it is still held. At the end anyone may take it.
  const [row] = await holds(h);
  assert.equal(row!.until, deletedAt + usernameHoldSeconds);
  h.clock.offset += usernameHoldSeconds - 1;
  assert.equal(
    (await claim(h, 'gil@example.invalid', 'ada_hold')).body.error.code,
    'username_taken',
  );
  h.clock.offset += 1;
  // The row is still there: reads ignore an ended hold, so a late sweep never extends one.
  assert.equal((await holds(h)).length, 1);
  const free = await claim(h, 'gil@example.invalid', 'ada_hold');
  assert.equal(free.status, 201, JSON.stringify(free.body));
});

test('a held answer costs the same lookup allowance as a taken one', async (t) => {
  const h = await harness(t, { rateLimits: { lookup: { count: 2, seconds: 600 } } });
  const ada = await h.person('ada_rate');
  await h.person('bea_rate');
  await remove(h, ada);
  const { grant } = await h.signIn('cyd@example.invalid');
  const statuses = [];
  for (const username of ['ada_rate', 'bea_rate', 'ada_rate']) {
    statuses.push((await h.call('POST', '/account', { body: { grant, username } })).status);
  }
  assert.deepEqual(statuses, [409, 409, 429]);
});

test('the sweep removes ended holds and the table keeps no readable trace', async (t) => {
  const h = await harness(t);
  const ada = await h.person('ada_sweep');
  const bea = await h.person('bea_sweep');
  await remove(h, ada);
  h.clock.offset += 10;
  await remove(h, bea);
  const rows = await holds(h);
  assert.equal(rows.length, 2);
  assert.deepEqual(Object.keys(rows[0]!).sort(), ['name_hash', 'until']);
  const dump = JSON.stringify(rows);
  for (const needle of [
    'ada_sweep',
    'bea_sweep',
    ada.email,
    bea.email,
    ada.accountId,
    bea.accountId,
  ]) {
    assert.equal(dump.includes(needle), false, needle);
  }
  // Ada's hold has ended, Bea's has ten seconds left.
  h.clock.offset += usernameHoldSeconds - 10;
  await purgeUsernameHolds(h.service.context);
  assert.equal((await holds(h)).length, 1);
  h.clock.offset += 10;
  await purgeUsernameHolds(h.service.context);
  assert.deepEqual(await holds(h), []);
});

test('only deletion creates a hold', async (t) => {
  const h = await harness(t);
  // An account that never chose a username holds nothing.
  await h.signIn('nameless@example.invalid');
  // Sign-out and replacement keep the account and its name.
  const ada = await h.person('ada_keep');
  assert.equal((await h.call('POST', '/logout', { session: ada.session })).status, 204);
  const bea = await h.person('bea_keep');
  const again = await h.signIn(bea.email);
  const replaced = await h.call('POST', '/installations', {
    body: {
      grant: again.grant,
      requestId: crypto.randomUUID(),
      kind: 'browser',
      replace: {
        installationId: bea.installationId,
        generation: bea.generation,
        acknowledgeReset: true,
      },
    },
  });
  assert.equal(replaced.status, 201);
  assert.deepEqual(await holds(h), []);
  const cyd = await h.person('cyd_gone');
  await remove(h, cyd);
  assert.equal((await holds(h)).length, 1);
  // Deletion leaves no row about the account besides the hold.
  for (const [table, column] of [
    ['accounts', 'id'],
    ['installations', 'account_id'],
    ['conversations', 'low'],
    ['changes', 'account_id'],
  ]) {
    const { rows } = await h.service.context.db.query(
      `select count(*)::int as n from ${table} where ${column} = $1`,
      [cyd.accountId],
    );
    assert.equal(rows[0].n, 0, table);
  }
});
