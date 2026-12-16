import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { database } from './cluster.mjs';

// Two fictional accounts, a and b, in one verified conversation. Role names stand in for
// authenticated installations. The operator supplies time, sign-ins and comparisons.
function service(t) {
  const db = database(t);
  db.load('replacement.sql');
  const signIn = (request, account, device, platform) =>
    db.sql(`SELECT sign_in('${request}', '${account}', '${device}', '${platform}')`);
  const verify = (verifier, subject) => db.sql(`SELECT verify('${verifier}', '${subject}')`);
  const generation = (account) => db.sql(`SELECT generation_of('${account}')`);
  return { ...db, signIn, verify, generation };
}

const quote = (value) => (value === null ? 'NULL' : `'${value}'`);
const confirm = (request, retiring, generation, acknowledged = true) =>
  `SELECT confirm('${request}', ${quote(retiring)}, ${generation}, ${acknowledged})`;

// Every client operation of a retired, cancelled, pending or unreconciled installation.
async function denied(connection) {
  for (const statement of [
    'SELECT grants()',
    'SELECT inbox()',
    "SELECT send('probe', 'b_web')",
    "SELECT send('probe', 'a_phone')",
    "SELECT resend('probe', 'probe2', 'b_web', true)",
    'SELECT subscribe()',
    'SELECT updates()',
    "SELECT receipt('probe')",
    'SELECT outbox()',
    'SELECT notices()',
    'SELECT remove_self()',
  ]) {
    assert.equal(await connection(statement), 'denied', statement);
  }
}

// The committed state that an interrupted replacement must leave untouched.
const SNAPSHOT = `SELECT string_agg(x, ' | ' ORDER BY x) FROM (
  SELECT format('i %s %s %s %s', device, state, generation, reconciled) x FROM installations
  UNION ALL SELECT format('r %s %s', request, state) FROM requests
  UNION ALL SELECT format('e %s %s %s', id, recipient, state) FROM envelopes
  UNION ALL SELECT format('v %s %s', verifier, subject) FROM verifications
  UNION ALL SELECT format('s %s', device) FROM subscribers) q`;

const envelopes = (db) =>
  db.sql(
    "SELECT string_agg(id || '>' || recipient || ':' || state, ' ' ORDER BY id) FROM envelopes",
  );

// Runs a statement as the operator and reports the SQLSTATE instead of failing.
function attempt(db, statement) {
  return db.sql(`CREATE FUNCTION pg_temp.attempt(statement text) RETURNS text LANGUAGE plpgsql
    AS $f$ BEGIN EXECUTE statement; RETURN 'applied';
    EXCEPTION WHEN others THEN RETURN SQLSTATE; END $f$;
    SELECT pg_temp.attempt($s$${statement}$s$);`);
}

function trace(db) {
  return db
    .sql(
      `SELECT format('t=%s %s g%s %s', tick, upper(account), generation, event)
       FROM trace ORDER BY seq`,
    )
    .split('\n');
}

// Hold an open replacement until every contender is observed waiting, then commit.
async function contend(db, holder, change, expected, contenders) {
  const monitor = db.connect('operator');
  const holderPid = Number(await holder('SELECT pg_backend_pid()'));
  const pids = [];
  for (const [connection] of contenders) {
    pids.push(Number(await connection('SELECT pg_backend_pid()')));
  }
  const before = db.sql(SNAPSHOT);
  await holder('BEGIN');
  assert.equal(await holder(change), expected);
  // The uncommitted change is invisible to everyone else.
  assert.equal(db.sql(SNAPSHOT), before);
  const pending = contenders.map(([connection, statement]) => connection(statement));
  let blockers = [];
  try {
    for (let tries = 0; tries < 300; tries++) {
      blockers = [];
      for (const pid of pids) {
        blockers.push((await monitor(`SELECT pg_blocking_pids(${pid})`)).replace(/[{}]/g, ''));
      }
      if (blockers.every((list) => list !== '')) break;
      await delay(10);
    }
  } finally {
    await holder('COMMIT');
  }
  const results = await Promise.all(pending);
  assert.ok(
    blockers.every((list) => list !== ''),
    'a contender never waited: ' + blockers.join(';'),
  );
  // One contender waits on the open transaction itself; others may queue behind it.
  assert.ok(
    blockers.some((list) => list.split(',').map(Number).includes(holderPid)),
    'no contender was blocked by the open transaction',
  );
  contenders.forEach(([, statement, outcome], index) =>
    assert.equal(results[index], outcome, statement),
  );
  return blockers;
}

test('the schema keeps one active installation and tabs share its record', async (t) => {
  const db = service(t);
  const { sql, connect } = db;
  assert.equal(sql('SHOW listen_addresses'), '');
  const phone = connect('a_phone');
  const tab = connect('b_web');
  const otherTab = connect('b_web');
  const tabPid = await tab('SELECT pg_backend_pid()');
  const otherPid = await otherTab('SELECT pg_backend_pid()');
  assert.notEqual(tabPid, otherPid);
  assert.equal(await tab('SELECT whoami()'), 'active 1');
  assert.equal(await otherTab('SELECT whoami()'), 'active 1');
  assert.equal(await phone("SELECT send('a1', 'b_web')"), 'accepted');
  assert.equal(await tab('SELECT subscribe()'), 'subscribed');
  // One installation record: a subscription from one tab is the profile's subscription.
  assert.equal(await otherTab('SELECT updates()'), 'a1');
  assert.equal(await otherTab('SELECT inbox()'), 'a1');
  assert.equal(await tab('SELECT inbox()'), 'a1');
  assert.equal(await tab("SELECT receipt('a1')"), 'recorded');
  assert.equal(await otherTab("SELECT receipt('a1')"), 'recorded');
  assert.equal(sql("SELECT count(*) FROM installations WHERE device = 'b_web'"), '1');

  // Clients reach state only through their functions.
  for (const table of ['installations', 'requests', 'envelopes', 'verifications', 'trace']) {
    assert.equal(sql(`SELECT has_table_privilege('b_web', '${table}', 'SELECT')`), 'f');
  }
  for (const fn of ['retire(name)', 'sign_in(text,text,name,text)', 'verify(name,name)']) {
    assert.equal(sql(`SELECT has_function_privilege('b_web', '${fn}', 'EXECUTE')`), 'f');
  }

  assert.equal(db.signIn('r-phone', 'b', 'b_phone', 'phone'), 'pending');
  assert.equal(db.signIn('r-web2', 'b', 'b_web2', 'web'), 'pending');
  // Even the operator cannot enable a second identity before retiring the first.
  const enable = "UPDATE installations SET state = 'active', generation = 2 WHERE device = ";
  assert.equal(attempt(db, enable + "'b_phone'"), '23505');
  assert.equal(
    attempt(db, "INSERT INTO installations VALUES ('a_web', 'a', 'web', 'active', 2, true)"),
    '23505',
  );
  assert.equal(sql("SELECT count(*) FROM installations WHERE state = 'active'"), '2');

  const candidate = connect('b_phone');
  assert.equal(await candidate(confirm('r-phone', 'b_web', 1)), 'replaced 2');
  // Both tabs lose access together on their existing connections.
  assert.equal(await tab('SELECT pg_backend_pid()'), tabPid);
  assert.equal(await otherTab('SELECT pg_backend_pid()'), otherPid);
  await denied(tab);
  await denied(otherTab);
  assert.equal(await tab('SELECT whoami()'), 'retired 1');
  assert.equal(await otherTab('SELECT whoami()'), 'retired 1');

  // Retired and superseded records cannot be revived, and one prior state has one winner.
  assert.equal(
    attempt(db, "UPDATE installations SET state = 'active' WHERE device = 'b_web'"),
    'P0001',
  );
  assert.equal(attempt(db, enable + "'b_web2'"), 'P0001');
  assert.equal(
    attempt(db, "UPDATE requests SET state = 'pending' WHERE request = 'r-web2'"),
    'P0001',
  );
  sql(`INSERT INTO installations (device, account, platform, state) VALUES ('b_phone2', 'b', 'phone', 'pending');
       INSERT INTO requests (request, account, candidate, retires, prior_generation, created, expires)
       VALUES ('forged', 'b', 'b_phone2', 'b_web', 1, 0, 99);`);
  assert.equal(
    attempt(
      db,
      "UPDATE requests SET state = 'replaced', enabled_generation = 2 WHERE request = 'forged'",
    ),
    '23505',
  );
  assert.equal(attempt(db, "DELETE FROM installations WHERE device = 'b_web'"), 'P0001');
  assert.equal(attempt(db, "UPDATE envelopes SET recipient = 'b_phone' WHERE id = 'a1'"), 'P0001');
  assert.equal(
    sql(
      "SELECT string_agg(device || ':' || state, ' ' ORDER BY device) FROM installations WHERE account = 'b'",
    ),
    'b_phone:active b_phone2:pending b_web:retired b_web2:cancelled',
  );
});

test('a sign-in elsewhere only creates a request and cancellation leaves the original intact', async (t) => {
  const db = service(t);
  const { sql, connect } = db;
  const phone = connect('a_phone');
  const browser = connect('b_web');
  const web = connect('a_web');
  assert.equal(await phone('SELECT subscribe()'), 'subscribed');
  const before = sql(
    "SELECT state, generation, reconciled FROM installations WHERE device = 'a_phone'",
  );

  assert.equal(db.signIn('r-web', 'a', 'a_web', 'web'), 'pending');
  // The current installation keeps every capability and is told about the request.
  assert.equal(await phone('SELECT whoami()'), 'active 1');
  assert.equal(await phone('SELECT notices()'), 'r-web');
  assert.equal(await phone('SELECT grants()'), 'b_web');
  assert.equal(await browser('SELECT grants()'), 'a_phone');
  assert.equal(await phone("SELECT send('a1', 'b_web')"), 'accepted');
  assert.equal(await browser("SELECT send('b1', 'a_phone')"), 'accepted');
  assert.equal(await phone('SELECT updates()'), 'b1');
  assert.equal(await phone('SELECT inbox()'), 'b1');
  assert.equal(await phone("SELECT receipt('b1')"), 'recorded');
  assert.equal(await browser('SELECT inbox()'), 'a1');
  assert.equal(await web('SELECT whoami()'), 'pending');
  await denied(web);
  assert.equal(db.generation('a'), '1');
  assert.equal(sql('SELECT count(*) FROM verifications'), '2');

  // No silent replacement: the reset must be acknowledged, and nothing changes meanwhile.
  assert.equal(await web(confirm('r-web', 'a_phone', 1, false)), 'unacknowledged');
  assert.equal(await web(confirm('r-web', 'a_phone', 1, null)), 'unacknowledged');
  assert.equal(await phone('SELECT whoami()'), 'active 1');
  assert.equal(await web("SELECT cancel('r-web')"), 'cancelled');
  assert.equal(await web('SELECT whoami()'), 'cancelled');
  assert.equal(await web(confirm('r-web', 'a_phone', 1)), 'cancelled');
  assert.equal(await web("SELECT outcome('r-web')"), 'cancelled');
  await denied(web);
  assert.equal(db.signIn('r-web-again', 'a', 'a_web', 'web'), 'refused');

  // The current installation can also cancel. Another account cannot.
  assert.equal(db.signIn('r-web2', 'a', 'a_web2', 'web'), 'pending');
  assert.equal(await browser("SELECT cancel('r-web2')"), 'unknown');
  assert.equal(await phone("SELECT cancel('r-web2')"), 'cancelled');
  assert.equal(await connect('a_web2')(confirm('r-web2', 'a_phone', 1)), 'cancelled');

  // A cancellation that commits first wins over a confirmation waiting behind it.
  assert.equal(db.signIn('r-phone2', 'a', 'a_phone2', 'phone'), 'pending');
  const replacement = connect('a_phone2');
  await contend(db, phone, "SELECT cancel('r-phone2')", 'cancelled', [
    [replacement, confirm('r-phone2', 'a_phone', 1), 'cancelled'],
  ]);
  await denied(replacement);

  assert.equal(
    sql("SELECT state, generation, reconciled FROM installations WHERE device = 'a_phone'"),
    before,
  );
  assert.equal(db.generation('a'), '1');
  assert.equal(await phone('SELECT notices()'), '');
  assert.equal(await phone("SELECT send('a2', 'b_web')"), 'accepted');
  assert.equal(await browser('SELECT inbox()'), 'a1 a2');
  assert.equal(await phone('SELECT outbox()'), 'a1:delivered a2:delivered');
  assert.equal(sql("SELECT count(*) FROM subscribers WHERE device = 'a_phone'"), '1');
  assert.equal(sql('SELECT count(*) FROM verifications'), '2');
});

test('two confirmed requests race and the loser can never be revived', async (t) => {
  const db = service(t);
  const { sql, connect } = db;
  const phone = connect('a_phone');
  assert.equal(db.signIn('r-web', 'a', 'a_web', 'web'), 'pending');
  assert.equal(db.signIn('r-web2', 'a', 'a_web2', 'web'), 'pending');
  const winner = connect('a_web');
  const loser = connect('a_web2');
  await contend(db, winner, confirm('r-web', 'a_phone', 1), 'replaced 2', [
    [loser, confirm('r-web2', 'a_phone', 1), 'superseded'],
  ]);
  assert.equal(sql("SELECT count(*) FROM requests WHERE state = 'replaced'"), '1');
  assert.equal(db.generation('a'), '2');
  assert.equal(await loser('SELECT whoami()'), 'cancelled');
  assert.equal(await loser("SELECT outcome('r-web2')"), 'superseded');
  await denied(loser);
  await denied(phone);
  assert.equal(await winner("SELECT outcome('r-web')"), 'replaced 2');
  assert.equal(await winner('SELECT inbox()'), '');
  // Naming the new state does not revive the losing request.
  assert.equal(await loser(confirm('r-web2', 'a_web', 2)), 'superseded');

  // The winner is replaced in turn, then removed. The loser stays dead throughout.
  assert.equal(db.signIn('r-phone2', 'a', 'a_phone2', 'phone'), 'pending');
  const phone2 = connect('a_phone2');
  assert.equal(await phone2(confirm('r-phone2', 'a_web', 2)), 'replaced 3');
  assert.equal(await phone2("SELECT outcome('r-phone2')"), 'replaced 3');
  assert.equal(await loser(confirm('r-web2', 'a_phone2', 3)), 'superseded');
  assert.equal(await phone2('SELECT remove_self()'), 'removed');
  assert.equal(
    sql("SELECT count(*) FROM installations WHERE account = 'a' AND state = 'active'"),
    '0',
  );
  assert.equal(await loser(confirm('r-web2', null, 3)), 'superseded');
  assert.equal(await loser("SELECT outcome('r-web2')"), 'superseded');
  assert.equal(db.signIn('r-web2-again', 'a', 'a_web2', 'web'), 'refused');
  await denied(loser);
  await denied(winner);
  await denied(phone2);
  assert.equal(sql("SELECT count(*) FROM envelopes WHERE recipient = 'a_web2'"), '0');
  assert.equal(
    sql("SELECT count(*) FROM verifications WHERE 'a_web2' IN (verifier, subject)"),
    '0',
  );
});

test('stale, substituted, replayed and expired requests are rejected', async (t) => {
  const db = service(t);
  const { sql, connect } = db;
  const phone = connect('a_phone');
  const browser = connect('b_web');
  assert.equal(db.signIn('r-web', 'a', 'a_web', 'web'), 'pending');
  assert.equal(db.signIn('r-web2', 'a', 'a_web2', 'web'), 'pending');
  const web = connect('a_web');
  const other = connect('a_web2');
  // Substituted: another installation presents the request, or names a different target.
  assert.equal(await other(confirm('r-web', 'a_phone', 1)), 'substituted');
  assert.equal(await phone(confirm('r-web', 'a_phone', 1)), 'substituted');
  assert.equal(await browser(confirm('r-web', 'a_phone', 1)), 'substituted');
  assert.equal(await web(confirm('r-web', 'b_web', 1)), 'substituted');
  assert.equal(await web(confirm('r-web', null, 1)), 'substituted');
  // Stale: an older generation than the one shown in the reset explanation.
  assert.equal(await web(confirm('r-web', 'a_phone', 0)), 'stale');
  assert.equal(await web(confirm('unknown', 'a_phone', 1)), 'unknown');
  assert.equal(await phone('SELECT whoami()'), 'active 1');
  assert.equal(db.generation('a'), '1');

  assert.equal(await web(confirm('r-web', 'a_phone', 1)), 'replaced 2');
  assert.equal(await web("SELECT outcome('r-web')"), 'replaced 2');
  // Replayed: the completed request cannot authorize another change.
  assert.equal(await web(confirm('r-web', 'a_web', 2)), 'replayed');
  assert.equal(await web(confirm('r-web', 'a_phone', 1, false)), 'replayed');
  assert.equal(await other(confirm('r-web', 'a_phone', 1)), 'substituted');
  assert.equal(await other(confirm('r-web2', 'a_phone', 1)), 'superseded');
  assert.equal(db.generation('a'), '2');

  sql('UPDATE service SET tick = 10');
  assert.equal(db.signIn('r-phone2', 'a', 'a_phone2', 'phone'), 'pending');
  const phone2 = connect('a_phone2');
  assert.equal(await phone2(confirm('r-phone2', 'a_web', 1)), 'stale');
  assert.equal(await phone2(confirm('r-phone2', 'a_phone', 1)), 'substituted');
  // Expired: 15 ticks after the sign-in, even with the correct target and generation.
  sql('UPDATE service SET tick = 25');
  assert.equal(await phone2(confirm('r-phone2', 'a_web', 2)), 'expired');
  assert.equal(await phone2("SELECT outcome('r-phone2')"), 'expired');
  assert.equal(await phone2(confirm('r-phone2', 'a_web', 2)), 'expired');
  assert.equal(await phone2('SELECT whoami()'), 'cancelled');
  await denied(phone2);
  assert.equal(await web('SELECT whoami()'), 'active 2');
  assert.equal(await web('SELECT notices()'), '');
  assert.equal(db.generation('a'), '2');
  assert.equal(
    sql("SELECT string_agg(request || ':' || state, ' ' ORDER BY request) FROM requests"),
    'r-phone2:expired r-web:replaced r-web2:superseded',
  );
});

test('a lost reply is recovered by retrying after restarting either side', async (t) => {
  const db = service(t);
  const { sql, connect } = db;
  const phone = connect('a_phone');
  assert.equal(db.signIn('r-web', 'a', 'a_web', 'web'), 'pending');
  // The confirmation commits but its reply is discarded, as if the client crashed.
  sql(confirm('r-web', 'a_phone', 1), 'a_web');
  await denied(phone);
  // The restarted client does not know the outcome and has no access until it learns it.
  const web = connect('a_web');
  assert.equal(await web('SELECT whoami()'), 'active 2 unreconciled');
  await denied(web);
  assert.equal(await web(confirm('r-web', 'a_phone', 1)), 'replaced 2');
  assert.equal(await web("SELECT cancel('r-web')"), 'replaced 2');
  await denied(web);
  assert.equal(await web(confirm('r-web', 'a_phone', 1)), 'replaced 2');
  assert.equal(db.generation('a'), '2');
  assert.equal(await web("SELECT outcome('r-web')"), 'replaced 2');
  assert.equal(await web('SELECT inbox()'), '');
  assert.equal(await web('SELECT grants()'), '');

  // The same loss followed by an immediate service stop, then a new client session.
  const browser = connect('b_web');
  assert.equal(await browser('SELECT subscribe()'), 'subscribed');
  assert.equal(db.signIn('r-phone', 'b', 'b_phone', 'phone'), 'pending');
  sql(confirm('r-phone', 'b_web', 1), 'b_phone');
  db.restart('immediate');
  const restarted = connect('b_phone');
  await denied(restarted);
  await denied(connect('b_web'));
  assert.equal(await restarted(confirm('r-phone', 'b_web', 1)), 'replaced 2');
  assert.equal(await restarted(confirm('r-phone', 'b_web', 1)), 'replaced 2');
  assert.equal(await restarted("SELECT outcome('r-phone')"), 'replaced 2');
  assert.equal(await restarted('SELECT whoami()'), 'active 2');
  // One replacement per account despite the retries.
  assert.equal(db.generation('b'), '2');
  assert.equal(sql("SELECT count(*) FROM requests WHERE state = 'replaced'"), '2');
  assert.equal(sql("SELECT count(*) FROM trace WHERE event LIKE 'confirm %'"), '2');
  assert.equal(sql('SELECT count(*) FROM subscribers'), '0');
});

test('an interrupted replacement leaves the previous state and competing request intact', async (t) => {
  const db = service(t);
  const { sql, connect } = db;
  const browser = connect('b_web');
  assert.equal(await connect('a_phone')('SELECT subscribe()'), 'subscribed');
  assert.equal(await browser("SELECT send('b1', 'a_phone')"), 'accepted');
  assert.equal(db.signIn('r-web', 'a', 'a_web', 'web'), 'pending');
  assert.equal(db.signIn('r-web2', 'a', 'a_web2', 'web'), 'pending');
  const before = sql(SNAPSHOT);

  // A fault after the old installation is retired aborts the confirmation part-way.
  sql("INSERT INTO faults VALUES ('after-retire')");
  const web = connect('a_web');
  await web(`CREATE FUNCTION pg_temp.attempt(statement text) RETURNS text LANGUAGE plpgsql
    AS $f$ BEGIN EXECUTE statement; RETURN 'completed';
    EXCEPTION WHEN others THEN RETURN SQLERRM; END $f$`);
  assert.equal(
    await web(`SELECT pg_temp.attempt($s$${confirm('r-web', 'a_phone', 1)}$s$)`),
    'injected fault after retiring a_phone',
  );
  sql('DELETE FROM faults');
  assert.equal(sql(SNAPSHOT), before);

  // A crash while the confirming transaction is open.
  await web('BEGIN');
  assert.equal(await web(confirm('r-web', 'a_phone', 1)), 'replaced 2');
  assert.equal(sql(SNAPSHOT), before);
  db.restart('immediate');
  assert.equal(sql(SNAPSHOT), before);

  // An explicit rollback while the old installation waits with a fetch in flight.
  const phone = connect('a_phone');
  const candidate = connect('a_web');
  const monitor = connect('operator');
  const phonePid = await phone('SELECT pg_backend_pid()');
  await candidate('BEGIN');
  assert.equal(await candidate(confirm('r-web', 'a_phone', 1)), 'replaced 2');
  const inflight = phone('SELECT inbox()');
  let waiting = false;
  for (let tries = 0; tries < 300 && !waiting; tries++) {
    waiting = (await monitor(`SELECT cardinality(pg_blocking_pids(${phonePid})) > 0`)) === 't';
    if (!waiting) await delay(10);
  }
  await candidate('ROLLBACK');
  assert.ok(waiting, 'the old installation never waited on the replacement');
  assert.equal(await inflight, 'b1');
  assert.equal(sql(SNAPSHOT), before.replace('e b1 a_phone queued', 'e b1 a_phone delivered'));
  assert.equal(await phone('SELECT whoami()'), 'active 1');
  assert.equal(await phone('SELECT grants()'), 'b_web');
  assert.equal(await phone("SELECT receipt('b1')"), 'recorded');
  assert.equal(db.generation('a'), '1');

  // The competing request survived every interruption and can still win.
  const other = connect('a_web2');
  assert.equal(await other(confirm('r-web2', 'a_phone', 1)), 'replaced 2');
  assert.equal(await candidate(confirm('r-web', 'a_phone', 1)), 'superseded');
  assert.equal(sql("SELECT count(*) FROM trace WHERE event LIKE 'confirm %'"), '1');
});

test('phone to browser to phone: retire first, hold queues, start empty, verify again', async (t) => {
  const db = service(t);
  const { sql, connect } = db;
  const phone = connect('a_phone');
  const phoneTab = connect('a_phone');
  const browser = connect('b_web');
  assert.equal(await phone('SELECT subscribe()'), 'subscribed');

  sql('UPDATE service SET tick = 1');
  assert.equal(await phone("SELECT send('a1', 'b_web')"), 'accepted');
  assert.equal(await browser('SELECT inbox()'), 'a1');
  assert.equal(await browser("SELECT receipt('a1')"), 'recorded');
  assert.equal(await browser("SELECT send('b1', 'a_phone')"), 'accepted');
  assert.equal(await phone('SELECT inbox()'), 'b1');
  assert.equal(await phone("SELECT receipt('b1')"), 'recorded');

  sql('UPDATE service SET tick = 2');
  assert.equal(db.signIn('r-web', 'a', 'a_web', 'web'), 'pending');
  sql('UPDATE service SET tick = 3');
  // Pending work on both sides when the replacement starts.
  assert.equal(await browser("SELECT send('b2', 'a_phone')"), 'accepted');
  assert.equal(await phone("SELECT send('a2', 'b_web')"), 'accepted');
  assert.equal(await phone('SELECT updates()'), 'b2');

  sql('UPDATE service SET tick = 4');
  const web = connect('a_web');
  const phonePid = await phone('SELECT pg_backend_pid()');
  // In-flight calls from the old installation and from b wait behind the open replacement.
  const blockers = await contend(db, web, confirm('r-web', 'a_phone', 1), 'replaced 2', [
    [phoneTab, 'SELECT inbox()', 'denied'],
    [phone, "SELECT send('a3', 'b_web')", 'denied'],
    [browser, "SELECT send('b3', 'a_phone')", 'unverified'],
  ]);
  t.diagnostic('contenders blocked by ' + blockers.join('; '));
  assert.equal(await phone('SELECT pg_backend_pid()'), phonePid);
  await denied(phone);
  await denied(phoneTab);
  assert.equal(await phone('SELECT whoami()'), 'retired 1');
  // The new identity has nothing until it reads the committed outcome, then starts empty.
  await denied(web);
  assert.equal(await web("SELECT outcome('r-web')"), 'replaced 2');
  assert.equal(await web('SELECT inbox()'), '');
  assert.equal(await web('SELECT outbox()'), '');
  assert.equal(await web('SELECT grants()'), '');
  assert.equal(await web('SELECT notices()'), '');
  assert.equal(await web("SELECT receipt('b1')"), 'denied');
  assert.equal(await web('SELECT subscribe()'), 'subscribed');
  assert.equal(await web('SELECT updates()'), '');
  assert.equal(sql("SELECT count(*) FROM subscribers WHERE device = 'a_phone'"), '0');
  // Undelivered envelopes in both directions are held for the old identity, never moved.
  assert.equal(envelopes(db), 'a1>b_web:read a2>b_web:held b1>a_phone:read b2>a_phone:held');
  assert.equal(await browser('SELECT outbox()'), 'b1:read b2:held');
  assert.equal(await browser('SELECT inbox()'), 'a1');
  assert.equal(await browser('SELECT grants()'), '');

  // Both contacts verify the new identity before anything is released.
  sql('UPDATE service SET tick = 5');
  assert.equal(await browser("SELECT send('b4', 'a_web')"), 'unverified');
  assert.equal(await web("SELECT send('w1', 'b_web')"), 'unverified');
  assert.equal(await browser("SELECT resend('b2', 'b2-fresh', 'a_web', true)"), 'unverified');
  assert.equal(db.verify('a_phone', 'b_web'), 'f');
  assert.equal(db.verify('b_web', 'a_web'), 't');
  assert.equal(await browser("SELECT send('b4', 'a_web')"), 'unverified');
  assert.equal(await browser('SELECT grants()'), '');
  assert.equal(db.verify('a_web', 'b_web'), 't');
  assert.equal(await browser('SELECT grants()'), 'a_web');
  assert.equal(await web('SELECT grants()'), 'b_web');
  // A send queued for the old identity is not released after verification on its own.
  assert.equal(await web('SELECT inbox()'), '');
  assert.equal(await browser('SELECT outbox()'), 'b1:read b2:held');
  assert.equal(await browser("SELECT resend('b2', 'b2-fresh', 'a_web', false)"), 'unconfirmed');
  assert.equal(await browser("SELECT resend('b2', 'b2-fresh', 'a_web', true)"), 'accepted');
  assert.equal(await web("SELECT resend('a2', 'a2-fresh', 'b_web', true)"), 'denied');
  assert.equal(await web('SELECT updates()'), 'b2-fresh');
  assert.equal(await web('SELECT inbox()'), 'b2-fresh');
  assert.equal(await web("SELECT receipt('b2-fresh')"), 'recorded');
  assert.equal(await web("SELECT send('w1', 'b_web')"), 'accepted');
  assert.equal(await browser('SELECT inbox()'), 'a1 w1');

  // Back to a new phone identity. The old phone cannot sign in again.
  sql('UPDATE service SET tick = 6');
  assert.equal(db.signIn('r-phone-old', 'a', 'a_phone', 'phone'), 'refused');
  assert.equal(db.signIn('r-phone2', 'a', 'a_phone2', 'phone'), 'pending');
  assert.equal(await browser("SELECT send('b5', 'a_web')"), 'accepted');
  sql('UPDATE service SET tick = 7');
  const phone2 = connect('a_phone2');
  assert.equal(await phone2(confirm('r-phone2', 'a_web', 2)), 'replaced 3');
  assert.equal(await phone2("SELECT outcome('r-phone2')"), 'replaced 3');
  await denied(web);
  assert.equal(await phone2('SELECT inbox()'), '');
  assert.equal(await phone2('SELECT outbox()'), '');
  assert.equal(await phone2('SELECT grants()'), '');
  // Verification of the browser identity does not carry over to the new phone.
  assert.equal(await browser("SELECT send('b6', 'a_phone2')"), 'unverified');
  assert.equal(db.verify('b_web', 'a_phone2'), 't');
  assert.equal(await browser("SELECT send('b6', 'a_phone2')"), 'unverified');
  sql('UPDATE service SET tick = 8');
  assert.equal(db.verify('a_phone2', 'b_web'), 't');
  assert.equal(await browser("SELECT send('b6', 'a_phone2')"), 'accepted');
  assert.equal(await phone2('SELECT inbox()'), 'b6');
  assert.equal(
    await browser('SELECT outbox()'),
    'b1:read b2:resent b2-fresh:read b5:held b6:delivered',
  );
  assert.equal(
    sql(
      "SELECT string_agg(DISTINCT recipient, ' ' ORDER BY recipient) FROM envelopes WHERE sender = 'b_web'",
    ),
    'a_phone a_phone2 a_web',
  );
  assert.equal(
    sql("SELECT count(*) FROM envelopes WHERE recipient = 'a_phone2' AND id <> 'b6'"),
    '0',
  );
  assert.equal(
    sql(
      "SELECT string_agg(device || '@' || generation, ' ' ORDER BY generation) FROM installations WHERE account = 'a' AND generation IS NOT NULL",
    ),
    'a_phone@1 a_web@2 a_phone2@3',
  );

  const lines = trace(db);
  for (const line of lines) t.diagnostic(line);
  assert.deepEqual(
    lines.filter((line) => line.includes(' confirm ')).map((line) => line.split(' ')[2]),
    ['g2', 'g3'],
  );
});

test('browser to phone, same-platform reinstall and total loss under the same reset rules', async (t) => {
  const db = service(t);
  const { sql, connect } = db;
  const phone = connect('a_phone');
  const browser = connect('b_web');

  // b moves from a browser profile to a phone.
  assert.equal(await phone("SELECT send('a1', 'b_web')"), 'accepted');
  assert.equal(db.signIn('r-b-phone', 'b', 'b_phone', 'phone'), 'pending');
  const bPhone = connect('b_phone');
  assert.equal(await bPhone(confirm('r-b-phone', 'b_web', 1)), 'replaced 2');
  assert.equal(await bPhone("SELECT outcome('r-b-phone')"), 'replaced 2');
  await denied(browser);
  assert.equal(await bPhone('SELECT inbox()'), '');
  assert.equal(await phone('SELECT outbox()'), 'a1:held');
  assert.equal(await phone("SELECT send('a2', 'b_phone')"), 'unverified');
  assert.equal(db.verify('a_phone', 'b_phone'), 't');
  assert.equal(db.verify('b_phone', 'a_phone'), 't');
  assert.equal(await phone("SELECT send('a2', 'b_phone')"), 'accepted');

  // Same-platform reinstall: the old phone's local state is gone and it never returns.
  sql('UPDATE service SET tick = 3');
  assert.equal(db.signIn('r-b-phone2', 'b', 'b_phone2', 'phone'), 'pending');
  const bPhone2 = connect('b_phone2');
  assert.equal(await bPhone2(confirm('r-b-phone2', 'b_phone', 1)), 'stale');
  assert.equal(await bPhone2(confirm('r-b-phone2', 'b_phone', 2, false)), 'unacknowledged');
  assert.equal(await bPhone2(confirm('r-b-phone2', 'b_phone', 2)), 'replaced 3');
  assert.equal(await bPhone2("SELECT outcome('r-b-phone2')"), 'replaced 3');
  await denied(bPhone);
  assert.equal(await bPhone2('SELECT inbox()'), '');
  assert.equal(await phone('SELECT outbox()'), 'a1:held a2:held');
  assert.equal(await phone("SELECT send('a3', 'b_phone2')"), 'unverified');
  assert.equal(db.verify('a_phone', 'b_phone2'), 't');
  assert.equal(db.verify('b_phone2', 'a_phone'), 't');
  assert.equal(await phone("SELECT resend('a2', 'a2-fresh', 'b_phone2', true)"), 'accepted');
  assert.equal(await bPhone2('SELECT inbox()'), 'a2-fresh');

  // Total loss, first form: a's only phone is gone. Recovery names it and resets.
  sql('UPDATE service SET tick = 5');
  assert.equal(await bPhone2("SELECT send('b1', 'a_phone')"), 'accepted');
  assert.equal(db.signIn('r-a-web', 'a', 'a_web', 'web'), 'pending');
  const web = connect('a_web');
  assert.equal(await web(confirm('r-a-web', 'a_phone', 1, false)), 'unacknowledged');
  assert.equal(await web(confirm('r-a-web', 'a_phone', 1)), 'replaced 2');
  assert.equal(await web("SELECT outcome('r-a-web')"), 'replaced 2');
  // The lost phone reconnects later with its old session and gets nothing.
  await denied(phone);
  assert.equal(await web('SELECT inbox()'), '');
  assert.equal(await bPhone2('SELECT outbox()'), 'b1:held');

  // Total loss, second form: the installation is removed first and the account has none.
  sql('UPDATE service SET tick = 7');
  assert.equal(await web('SELECT remove_self()'), 'removed');
  assert.equal(await bPhone2('SELECT grants()'), '');
  assert.equal(await bPhone2("SELECT send('b2', 'a_web')"), 'unverified');
  assert.equal(db.signIn('r-a-phone2', 'a', 'a_phone2', 'phone'), 'pending');
  const phone2 = connect('a_phone2');
  assert.equal(await phone2(confirm('r-a-phone2', 'a_web', 2)), 'substituted');
  assert.equal(await phone2(confirm('r-a-phone2', null, 1)), 'stale');
  assert.equal(await phone2(confirm('r-a-phone2', null, 2)), 'replaced 3');
  assert.equal(await phone2("SELECT outcome('r-a-phone2')"), 'replaced 3');
  assert.equal(await phone2('SELECT inbox()'), '');
  assert.equal(await phone2('SELECT grants()'), '');
  assert.equal(db.verify('a_phone2', 'b_phone2'), 't');
  assert.equal(db.verify('b_phone2', 'a_phone2'), 't');
  assert.equal(await bPhone2("SELECT resend('b1', 'b1-fresh', 'a_phone2', true)"), 'accepted');
  assert.equal(await phone2('SELECT inbox()'), 'b1-fresh');
  assert.equal(
    sql(
      "SELECT string_agg(device || '@' || generation || ':' || state, ' ' ORDER BY account, generation) FROM installations WHERE generation IS NOT NULL",
    ),
    'a_phone@1:retired a_web@2:retired a_phone2@3:active b_web@1:retired b_phone@2:retired b_phone2@3:active',
  );
  for (const line of trace(db)) t.diagnostic(line);
});
