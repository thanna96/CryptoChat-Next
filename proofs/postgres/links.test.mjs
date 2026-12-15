import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { database } from './cluster.mjs';

function pair(t) {
  const db = database(t);
  db.load('links.sql');
  db.sql(`
    INSERT INTO requests (ticket,target,approver,expires) VALUES
      ('web', 'a_web', 'a_phone', 60),
      ('laptop', 'a_laptop', 'a_phone', 60),
      ('phone', 'b_phone', 'b_web', 60),
      ('replacement', 'b_new', 'b_web', 60),
      ('old', 'a_web', 'a_phone', 1),
      ('other-account', 'b_new', 'a_web', 60);
    UPDATE room SET tick = 1;
  `);
  return db;
}

async function denied(connection) {
  assert.equal(await connection('SELECT grants()'), '');
  assert.equal(await connection('SELECT inbox()'), '');
  assert.equal(await connection('SELECT inbox(true)'), '');
  assert.equal(await connection('SELECT subscribe()'), 'f');
  assert.equal(await connection("SELECT acknowledge('queued')"), 'f');
}

// Hold one real transaction until the second statement has reached its row lock.
async function overlap(db, first, change, second, competing) {
  const monitor = db.connect('operator');
  const winnerPid = Number(await first('SELECT pg_backend_pid()'));
  const waitingPid = Number(await second('SELECT pg_backend_pid()'));
  assert.notEqual(winnerPid, waitingPid);
  await first('BEGIN');
  assert.equal(await first(change), 't');
  const contender = second(competing);
  let waiting = false;
  try {
    for (let tries = 0; tries < 150 && !waiting; tries++) {
      waiting =
        (await monitor('SELECT ' + winnerPid + ' = ANY(pg_blocking_pids(' + waitingPid + '))')) ===
        't';
      if (!waiting) await delay(10);
    }
  } finally {
    await first('COMMIT');
  }
  assert.equal(await contender, 'f');
  assert.ok(waiting, 'second statement never waited on the first');
}

test('the sponsoring installation must approve the exact request before expiry', async (t) => {
  const { connect, sql } = pair(t);
  const alice = connect('a_phone');
  const other = connect('a_web');
  const bob = connect('b_web');
  assert.equal(sql('SHOW listen_addresses'), '');
  await denied(other);
  assert.equal(await other("SELECT approve('web','a_web')"), 'f');
  assert.equal(await bob("SELECT approve('web','a_web')"), 'f');
  assert.equal(await alice("SELECT approve('web','a_laptop')"), 'f');
  assert.equal(await alice("SELECT approve('old','a_web')"), 'f');
  assert.equal(await alice("SELECT approve('web','a_web')"), 't');
  assert.equal(await alice("SELECT approve('web','a_web')"), 'f');
  // Active sponsor, different platforms, unoccupied phone slot, wrong account.
  assert.equal(await other("SELECT approve('other-account','b_new')"), 'f');
  assert.equal(await bob("SELECT approve('phone','b_phone')"), 't');
  assert.equal(await other('SELECT grants()'), 'a_phone\na_web\nb_phone\nb_web');
  assert.equal(sql('SELECT count(*) FROM requests WHERE used'), '2');
  assert.equal(sql("SELECT has_table_privilege('a_web','messages','SELECT')"), 'f');
  assert.equal(sql("SELECT has_function_privilege('a_web','retire(name)','EXECUTE')"), 'f');
});

test('two overlapping approvals for the same browser slot yield a single winner', async (t) => {
  const db = pair(t);
  const { connect, sql } = db;
  const first = connect('a_phone');
  const second = connect('a_phone');
  await overlap(
    db,
    first,
    "SELECT approve('web','a_web')",
    second,
    "SELECT approve('laptop','a_laptop')",
  );
  assert.equal(await second("SELECT approve('laptop','a_laptop','a_web')"), 'f');
  assert.equal(
    sql("SELECT device FROM installations WHERE person='a' AND platform='web' AND state='active'"),
    'a_web',
  );
  assert.equal(await first("SELECT submit('queued',2)"), 't');
  await denied(connect('a_laptop'));
  assert.equal(sql("SELECT count(*) FROM copies WHERE device='a_laptop'"), '0');
  assert.equal(await first("SELECT remove_device('a_web')"), 't');
  assert.equal(await second("SELECT approve('laptop','a_laptop')"), 'f');
});

test('a removal commits while a receipt waits and a delivery is still queued', async (t) => {
  const db = pair(t);
  const phone = db.connect('a_phone');
  const web = db.connect('a_web');
  const sender = db.connect('b_web');
  assert.equal(await phone("SELECT approve('web','a_web')"), 't');
  assert.equal(await web('SELECT subscribe()'), 't');
  assert.equal(await sender("SELECT submit('queued',2)"), 't');
  assert.equal(await web('SELECT inbox(true)'), 'queued');
  await overlap(db, phone, "SELECT remove_device('a_web')", web, "SELECT acknowledge('queued')");
  await denied(web);
  assert.equal(db.sql("SELECT first_delivery IS NULL FROM messages WHERE id='queued'"), 't');
  assert.equal(await phone("SELECT acknowledge('queued')"), 't');
  assert.equal(await sender("SELECT submit('held',2)"), 'f');
  assert.equal(await sender("SELECT submit('fresh',3)"), 't');
  assert.equal(db.sql("SELECT count(*) FROM copies WHERE device='a_web'"), '0');
});

test('account recovery loses access to old copies and holds sends for fresh verification', async (t) => {
  const { connect, sql } = pair(t);
  const sender = connect('a_phone');
  const browser = connect('b_web');
  const phone = connect('b_phone');
  const recovered = connect('b_new');
  assert.equal(await browser("SELECT approve('phone','b_phone')"), 't');
  assert.equal(await sender("SELECT submit('queued',2)"), 't');
  assert.equal(await phone('SELECT inbox()'), 'queued');
  // The operator supplies the account recovery outcome. Neither old installation survives.
  sql(`BEGIN;
       UPDATE room SET verified = false, roster = roster + 1;
       SELECT retire('b_web'), retire('b_phone');
       UPDATE installations SET state='active' WHERE device='b_new';
       COMMIT;`);
  await denied(browser);
  await denied(phone);
  assert.equal(await recovered('SELECT inbox()'), '');
  assert.equal(await recovered('SELECT grants()'), '');
  assert.equal(await sender('SELECT grants()'), '');
  assert.equal(await recovered("SELECT submit('hold',3)"), 'f');
  assert.equal(await recovered("SELECT submit('hold',NULL)"), 'f');
  assert.equal(await sender("SELECT submit('hold',3)"), 'f');
  sql('UPDATE room SET verified = true, roster = roster + 1');
  assert.equal(await sender("SELECT submit('old-roster',2)"), 'f');
  assert.equal(await recovered("SELECT submit('fresh',4)"), 't');
  assert.equal(await sender('SELECT inbox()'), 'fresh\nqueued');
  assert.equal(await recovered('SELECT inbox()'), 'fresh');
  assert.equal(await recovered("SELECT acknowledge('queued')"), 'f');
});

test('approval rollback preserves the original roster and a competing request', async (t) => {
  const { connect, sql } = pair(t);
  const first = connect('a_phone');
  const pending = connect('a_web');
  await first('BEGIN');
  assert.equal(await first("SELECT approve('web','a_web')"), 't');
  assert.equal(await pending('SELECT grants()'), '');
  assert.equal(sql('SELECT roster FROM room'), '1');
  await first('ROLLBACK');
  assert.equal(await first("SELECT approve('laptop','a_laptop')"), 't');
  assert.equal(sql('SELECT roster FROM room'), '2');
  await denied(pending);
});

test('both link directions, four senders, offline catch-up and recipient-only delivery', async (t) => {
  const { connect, sql } = pair(t);
  const phone = connect('a_phone');
  const browser = connect('b_web');
  assert.equal(await phone("SELECT approve('web','a_web')"), 't');
  assert.equal(await browser("SELECT approve('phone','b_phone')"), 't');
  // Two companions have no connection until after acceptance and an identical retry.
  assert.equal(await phone("SELECT submit('m1',3)"), 't');
  assert.equal(await phone("SELECT submit('m1',3)"), 't');
  assert.equal(await browser("SELECT submit('m1',3)"), 'f');
  const otherWeb = connect('a_web');
  const otherPhone = connect('b_phone');
  for (const query of [otherWeb, otherPhone]) assert.equal(await query('SELECT inbox()'), 'm1');
  assert.equal(await otherWeb("SELECT acknowledge('m1')"), 'f');
  assert.equal(sql("SELECT first_delivery IS NULL FROM messages WHERE id='m1'"), 't');
  assert.equal(await otherPhone("SELECT acknowledge('m1')"), 't');
  sql('UPDATE room SET tick=2');
  assert.equal(await browser("SELECT acknowledge('m1')"), 't');
  assert.equal(sql("SELECT first_delivery FROM messages WHERE id='m1'"), '1');
  assert.equal(await browser("SELECT submit('m2',3)"), 't');
  assert.equal(await otherWeb("SELECT submit('m3',3)"), 't');
  assert.equal(await otherPhone("SELECT submit('m4',3)"), 't');
  for (const query of [phone, browser, otherWeb, otherPhone]) {
    assert.equal(await query('SELECT inbox()'), 'm1\nm2\nm3\nm4');
  }
  assert.equal(sql('SELECT count(*) FROM copies'), '16');
});

test('replacement requires confirmation and revocation affects an already-open connection', async (t) => {
  const { connect, sql } = pair(t);
  const phone = connect('a_phone');
  const browser = connect('b_web');
  const prior = connect('a_web');
  const replacement = connect('a_laptop');
  const pid = await prior('SELECT pg_backend_pid()');
  await phone("SELECT approve('web','a_web')");
  await browser("SELECT approve('phone','b_phone')");
  assert.equal(await prior('SELECT subscribe()'), 't');
  assert.equal(await browser("SELECT submit('queued',3)"), 't');
  assert.equal(await prior('SELECT inbox(true)'), 'queued');
  sql(`INSERT INTO requests (ticket,target,approver,expires,replaces) VALUES
      ('fresh', 'a_laptop','a_phone',60,'a_web')`);
  assert.equal(await phone("SELECT approve('fresh','a_laptop')"), 'f');
  assert.equal(await phone("SELECT approve('fresh','a_laptop','b_web')"), 'f');
  assert.equal(await phone("SELECT approve('fresh','a_laptop','a_web')"), 't');
  assert.equal(await prior('SELECT pg_backend_pid()'), pid);
  await denied(prior);
  assert.equal(await prior("SELECT submit('retired',4)"), 'f');
  assert.equal(await prior("SELECT approve('web','a_web')"), 'f');
  assert.equal(await phone("SELECT submit('stale',3)"), 'f');
  assert.equal(await replacement('SELECT inbox()'), '');
  assert.equal(await replacement('SELECT subscribe()'), 't');
  assert.equal(await phone("SELECT submit('current',4)"), 't');
  assert.equal(await replacement('SELECT inbox(true)'), 'current');
  const otherTab = connect('a_laptop');
  assert.equal(await otherTab('SELECT inbox(true)'), 'current');
  await otherTab('BEGIN ISOLATION LEVEL REPEATABLE READ');
  assert.equal(await otherTab('SELECT grants()'), '');
  assert.equal(await browser("SELECT remove_device('a_laptop')"), 'f');
  assert.equal(await phone("SELECT remove_device('a_laptop')"), 't');
  assert.equal(await otherTab('SELECT inbox()'), '');
  await otherTab('COMMIT');
  await denied(otherTab);
  await denied(replacement);
  assert.equal(await replacement("SELECT submit('removed',5)"), 'f');
  assert.equal(await phone('SELECT grants()'), 'a_phone\nb_phone\nb_web');
  assert.equal(await phone("SELECT submit('after',5)"), 't');
  assert.equal(sql('SELECT count(*) FROM subscribers'), '0');
  assert.equal(sql("SELECT count(*) FROM copies WHERE device IN ('a_web','a_laptop')"), '0');
  assert.equal(sql("SELECT count(*) FROM messages WHERE id IN ('stale','retired','removed')"), '0');
});
