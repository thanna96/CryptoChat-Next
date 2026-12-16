import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { database } from './cluster.mjs';

// Times are hours after a synthetic start. Every clock value comes from the operator.
const START = Date.parse('2027-01-04T00:00:00Z');

// A version 7 UUID whose time field records the original send attempt.
function uuid7(hours, serial) {
  const time = Math.round(START + hours * 3600000)
    .toString(16)
    .padStart(12, '0');
  const tail = serial.toString(16).padStart(12, '0');
  return `${time.slice(0, 8)}-${time.slice(8)}-7000-8000-${tail}`;
}

const when = (time) => (typeof time === 'number' ? `t(${time})` : time);
const marker = (label) => `SYNTHETIC-ENVELOPE-${label}`;

function setup(t) {
  const db = database(t);
  db.load('expiry.sql');
  const at = (time, db_ = 'postgres') =>
    db.sql(`UPDATE clock SET now = ${when(time)}`, 'operator', db_);
  const row = (id, columns) => db.sql(`SELECT ${columns} FROM messages WHERE id = '${id}'`);
  return { ...db, at, row };
}

const send = (connection, id, thread, label) =>
  connection(`SELECT submit('${id}', '${thread}', convert_to('${marker(label)}', 'UTF8'))`);
const read = (connection, id, time, surface = 'thread') =>
  connection(`SELECT report_read('${id}', ${when(time)}, '${surface}')`);
const list = (text) => (text === '' ? [] : text.split('\n'));
const inbox = async (connection) => list(await connection('SELECT id FROM inbox() ORDER BY id'));
const rows = async (connection) =>
  list(await connection('SELECT id, hours(accepted), hours(deadline) FROM inbox() ORDER BY id'));
const sync = async (connection, ids) =>
  list(
    await connection(
      `SELECT id, hours(deadline), read_based FROM sync(ARRAY['${ids.join("','")}']::uuid[])`,
    ),
  );
const status = async (connection) => list(await connection('SELECT id, state FROM status()'));

// Reference reconciliation for one installation's local copies. A real client must
// enforce the same rules in protected platform storage, which this proof does not cover.
class Store {
  items = new Map();
  receive(lines) {
    for (const line of lines) {
      const [id, accepted, deadline] = line.split('|');
      if (this.items.has(id)) continue;
      this.items.set(id, { accepted: +accepted, known: +deadline, limit: Infinity });
    }
  }
  readLocally(id, hours) {
    const item = this.items.get(id);
    item.read ??= hours;
  }
  // IDs the service no longer reports are deleted. Server deadlines can only shorten.
  reconcile(lines) {
    const known = new Map(lines.map((line) => [line.split('|')[0], line.split('|')]));
    for (const [id, item] of this.items) {
      const update = known.get(id);
      if (!update) {
        this.items.delete(id);
        continue;
      }
      item.known = Math.min(item.known, +update[1]);
      if (update[2] === 't') item.limit = Math.min(item.limit, +update[1]);
    }
  }
  deadline(item) {
    // A read seen before the unread limit keeps its own 24 hours, unless an earlier
    // read elsewhere has already set a shorter shared deadline.
    if (item.read !== undefined && item.read < item.accepted + 168) {
      return Math.min(item.read + 24, item.limit);
    }
    return item.known;
  }
  visible(now) {
    for (const [id, item] of this.items) if (now >= this.deadline(item)) this.items.delete(id);
    return [...this.items.keys()].sort();
  }
}

// Hold one transaction until the second statement has reached the same row lock.
async function overlap(db, first, change, second, competing) {
  const monitor = db.connect('operator');
  const holder = Number(await first('SELECT pg_backend_pid()'));
  const waiter = Number(await second('SELECT pg_backend_pid()'));
  await first('BEGIN');
  const result = await first(change);
  const contender = second(competing);
  let waiting = false;
  try {
    for (let tries = 0; tries < 150 && !waiting; tries++) {
      waiting = (await monitor(`SELECT ${holder} = ANY(pg_blocking_pids(${waiter}))`)) === 't';
      if (!waiting) await delay(10);
    }
  } finally {
    await first('COMMIT');
  }
  assert.ok(waiting, 'second statement never waited on the first');
  return [result, await contender];
}

// Search every file below a directory for the raw bytes of a synthetic envelope.
function scan(directory, needle, root = directory, found = []) {
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    try {
      if (statSync(path).isDirectory()) scan(path, needle, root, found);
      else if (readFileSync(path).includes(needle)) found.push(relative(root, path));
    } catch (error) {
      // The server may remove a temporary file between listing and reading it.
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return found;
}

test('only an eligible recipient installation reading in the conversation starts the clock', async (t) => {
  const db = setup(t);
  const sender = db.connect('a_phone');
  const companion = db.connect('a_web');
  const reader = db.connect('b_phone');
  const pending = db.connect('b_web');
  const outsider = db.connect('c_phone');
  const m = uuid7(0, 1);
  assert.equal(await send(sender, m, 'ab', 'gates'), 't');
  for (const table of ['messages', 'copies', 'clock', 'accounts', 'installations']) {
    assert.equal(db.sql(`SELECT has_table_privilege('b_phone', '${table}', 'SELECT')`), 'f');
  }
  for (const operator of ['purge()', 'link(name)', 'reopen_after_restore(timestamptz)']) {
    assert.equal(db.sql(`SELECT has_function_privilege('b_phone', '${operator}', 'EXECUTE')`), 'f');
  }
  assert.equal(await read(outsider, m, 0), 'denied');
  assert.equal(await send(outsider, uuid7(0, 2), 'ab', 'outsider'), 'f');
  assert.deepEqual(await inbox(outsider), []);
  assert.deepEqual(await sync(outsider, [m]), []);
  assert.equal(await read(pending, m, 0), 'denied');
  assert.deepEqual(await inbox(pending), []);
  assert.equal(await read(reader, uuid7(0, 3), 0), 'denied');

  db.at(1);
  assert.equal(await read(reader, m, 1), 'unseen');
  assert.deepEqual(await inbox(reader), [m]);
  assert.equal(await read(reader, m, 0.5), 'unseen');
  for (const surface of ['preview', 'notification', 'import']) {
    assert.equal(await read(reader, m, 1, surface), 'ignored');
  }
  assert.equal(await read(sender, m, 1), 'ignored');
  assert.equal(await read(companion, m, 1), 'ignored');
  await reader('BEGIN ISOLATION LEVEL REPEATABLE READ');
  assert.equal(await read(reader, m, 1), 'denied');
  await reader('COMMIT');
  assert.equal(db.row(m, 'read_at IS NULL, hours(deadline)'), 't|168');
  assert.deepEqual(await status(sender), [`${m}|sent`]);

  // A device clock up to five minutes fast is clamped to service time. Beyond that it fails.
  assert.equal(await read(reader, m, "t(1) + interval '5 minutes 1 second'"), 'future');
  assert.equal(await read(reader, m, "t(1) + interval '4 minutes'"), 'recorded');
  assert.equal(db.row(m, 'hours(read_at), hours(deadline), read_based'), '1|25|t');
  assert.equal(await read(reader, m, 1), 'kept');
  db.at(2);
  assert.equal(await read(reader, m, 2), 'kept');
  assert.deepEqual(await status(sender), [`${m}|read`]);
  assert.deepEqual(await status(companion), [`${m}|read`]);

  db.sql("UPDATE installations SET state = 'retired' WHERE device = 'b_phone'");
  assert.equal(await read(reader, m, 0.9), 'denied');
  assert.deepEqual(await inbox(reader), []);
  assert.deepEqual(await sync(reader, [m]), []);
  assert.equal(db.row(m, 'hours(deadline)'), '25');
  // After expiry an outsider still cannot learn that the message existed.
  db.at(25);
  assert.equal(await read(outsider, m, 1), 'denied');
  assert.equal(await read(companion, m, 1), 'expired');
});

test('access ends exactly at each deadline even when the purge runs late', async (t) => {
  const db = setup(t);
  const devices = ['a_phone', 'a_web', 'b_phone'].map((device) => db.connect(device));
  const [sender, , reader] = devices;
  const unread = uuid7(0, 1);
  const seen = uuid7(0, 2);
  assert.equal(await send(sender, unread, 'ab', 'unread'), 't');
  assert.equal(await send(sender, seen, 'ab', 'seen'), 't');
  db.at(10);
  await inbox(reader);
  assert.equal(await read(reader, seen, 10), 'recorded');

  const visible = async () => Promise.all(devices.map((device) => inbox(device)));
  db.at("t(34) - interval '1 microsecond'");
  assert.deepEqual(await visible(), Array(3).fill([unread, seen]));
  db.at(34);
  assert.deepEqual(await visible(), Array(3).fill([unread]));
  assert.equal(await read(reader, seen, 33), 'expired');
  db.at("t(168) - interval '1 microsecond'");
  assert.deepEqual(await visible(), Array(3).fill([unread]));
  assert.deepEqual(await status(sender), [`${unread}|sent`]);
  for (const time of [168, "t(168) + interval '1 microsecond'"]) {
    db.at(time);
    assert.deepEqual(await visible(), [[], [], []]);
    assert.deepEqual(await status(sender), []);
    assert.equal(await read(reader, unread, 167.5), 'expired');
  }

  // Expired text is unreachable but still stored until the purge runs.
  db.at(178);
  assert.deepEqual(await visible(), [[], [], []]);
  assert.equal(db.sql('SELECT count(*) FROM messages WHERE envelope IS NOT NULL'), '2');
  assert.equal(db.sql('SELECT * FROM purge()'), '2|0');
  assert.equal(db.sql('SELECT count(*) FROM copies'), '0');
  assert.deepEqual(await sync(reader, [seen, unread]), [`${seen}|34|t`, `${unread}|168|f`].sort());
  db.at("t(192) - interval '1 microsecond'");
  assert.equal(db.sql('SELECT * FROM purge()'), '0|0');
  db.at(192);
  assert.equal(db.sql('SELECT * FROM purge()'), '0|2');
  assert.deepEqual(await sync(reader, [seen, unread]), []);
});

test('a first read at day six hour 23 extends every copy only when observed in time', async (t) => {
  const db = setup(t);
  const sender = db.connect('a_phone');
  const companion = db.connect('a_web');
  const reader = db.connect('b_phone');
  const online = uuid7(0, 1);
  const delayed = uuid7(0, 2);
  const late = uuid7(0, 3);
  for (const [id, label] of [
    [online, 'online'],
    [delayed, 'delayed'],
    [late, 'late'],
  ]) {
    assert.equal(await send(sender, id, 'ab', label), 't');
  }
  db.at(1);
  await inbox(reader);

  db.at(167);
  assert.equal(await read(reader, online, 167), 'recorded');
  // A device read offline at hour 166 and reconnected 90 minutes later, before the limit.
  db.at(167.5);
  assert.equal(await read(reader, delayed, 166), 'recorded');
  db.at(168.5);
  assert.equal(await read(reader, late, 167), 'expired');
  for (const device of [sender, companion, reader]) {
    assert.deepEqual(await inbox(device), [online, delayed].sort());
  }
  assert.equal(db.row(late, 'read_at IS NULL, hours(deadline)'), 't|168');
  assert.equal(db.sql('SELECT * FROM purge()'), '1|0');

  db.at("t(190) - interval '1 microsecond'");
  assert.deepEqual(await inbox(companion), [online, delayed].sort());
  db.at(190);
  assert.deepEqual(await inbox(companion), [online]);
  db.at("t(191) - interval '1 microsecond'");
  assert.deepEqual(await inbox(reader), [online]);
  db.at(191);
  for (const device of [sender, companion, reader]) assert.deepEqual(await inbox(device), []);
  assert.equal(db.sql('SELECT * FROM purge()'), '2|0');
  assert.deepEqual(await sync(sender, [online, delayed, late]), [
    ...[`${online}|191|t`, `${delayed}|190|t`, `${late}|168|f`].sort(),
  ]);
});

test('an offline read at day six hour 23 keeps its own window after the service purged', async (t) => {
  const db = setup(t);
  const sender = db.connect('a_phone');
  const reader = db.connect('b_phone');
  const senderStore = new Store();
  const readerStore = new Store();
  const m = uuid7(0, 1);
  assert.equal(await send(sender, m, 'ab', 'offline'), 't');
  db.at(1);
  senderStore.receive(await rows(sender));
  readerStore.receive(await rows(reader));

  // The phone loses its connection and shows the conversation at hour 167.
  readerStore.readLocally(m, 167);
  db.at(168);
  assert.equal(db.sql('SELECT * FROM purge()'), '1|0');
  senderStore.reconcile(await sync(sender, [m]));
  assert.deepEqual(senderStore.visible(168), []);

  db.at(170);
  assert.equal(await read(reader, m, 167), 'expired');
  assert.equal(
    db.row(m, 'envelope IS NULL, read_at IS NULL, hours(deadline), read_based'),
    't|t|168|f',
  );
  assert.deepEqual(await inbox(reader), []);
  assert.deepEqual(await inbox(sender), []);
  assert.deepEqual(await status(sender), []);
  assert.equal(await send(sender, m, 'ab', 'offline'), 'f');
  readerStore.reconcile(await sync(reader, [m]));
  assert.deepEqual(readerStore.visible(170), [m]);
  assert.deepEqual(readerStore.visible(190.99), [m]);
  assert.deepEqual(readerStore.visible(191), []);
  assert.equal(db.sql('SELECT count(*) FROM messages WHERE envelope IS NOT NULL'), '0');

  db.at(192);
  assert.equal(db.sql('SELECT * FROM purge()'), '0|1');
  assert.deepEqual(await sync(reader, [m]), []);
});

test('concurrent reads keep the earliest and a late earlier read only shortens', async (t) => {
  const db = setup(t);
  const sender = db.connect('a_phone');
  const phone = db.connect('b_phone');
  const browser = db.connect('b_web');
  const ids = [1, 2, 3, 4].map((serial) => uuid7(0, serial));
  for (const id of ids) assert.equal(await send(sender, id, 'ab', id), 't');
  assert.equal(db.sql("SELECT link('b_web')"), '4');
  db.at(1);
  const phoneStore = new Store();
  const browserStore = new Store();
  phoneStore.receive(await rows(phone));
  browserStore.receive(await rows(browser));

  db.at(100);
  const later = `SELECT report_read('${ids[0]}', t(95), 'thread')`;
  const earlier = `SELECT report_read('${ids[0]}', t(90), 'thread')`;
  assert.deepEqual(await overlap(db, phone, later, browser, earlier), ['recorded', 'recorded']);
  const reversedFirst = `SELECT report_read('${ids[1]}', t(90), 'thread')`;
  const reversedSecond = `SELECT report_read('${ids[1]}', t(95), 'thread')`;
  assert.deepEqual(await overlap(db, phone, reversedFirst, browser, reversedSecond), [
    'recorded',
    'kept',
  ]);
  assert.equal(db.row(ids[0], 'hours(deadline)'), '114');
  assert.equal(db.row(ids[1], 'hours(deadline)'), '114');

  // The browser reads online. The phone read earlier offline and reports later.
  assert.equal(await read(browser, ids[2], 100), 'recorded');
  browserStore.readLocally(ids[2], 100);
  phoneStore.readLocally(ids[2], 90);
  assert.equal(await read(browser, ids[3], 100), 'recorded');
  db.at(105);
  assert.equal(await read(phone, ids[3], 80), 'recorded');
  assert.deepEqual(await inbox(sender), ids.slice(0, 3).sort());
  db.at(110);
  assert.equal(await read(phone, ids[2], 90), 'recorded');
  assert.equal(db.row(ids[2], 'hours(deadline)'), '114');

  // A browser restored from stale storage at hour 116 still believes hour 124.
  db.at(116);
  assert.deepEqual(await inbox(browser), []);
  assert.equal(browserStore.visible(116).includes(ids[2]), true);
  browserStore.reconcile(await sync(browser, ids));
  phoneStore.reconcile(await sync(phone, ids));
  assert.deepEqual(browserStore.visible(116), []);
  assert.deepEqual(phoneStore.visible(116), []);
  assert.equal(db.sql('SELECT * FROM purge()'), '4|0');
});

test('restarts preserve committed deadlines and lose an uncommitted read', async (t) => {
  const db = setup(t);
  const sender = db.connect('a_phone');
  const committed = uuid7(0, 1);
  const interrupted = uuid7(0, 2);
  assert.equal(await send(sender, committed, 'ab', 'committed'), 't');
  assert.equal(await send(sender, interrupted, 'ab', 'interrupted'), 't');
  db.at(1);
  const reader = db.connect('b_phone');
  await inbox(reader);
  db.at(50);
  assert.equal(await read(reader, committed, 50), 'recorded');
  const pending = db.connect('b_phone');
  await pending('BEGIN');
  assert.equal(await read(pending, interrupted, 50), 'recorded');
  db.restart('immediate');

  assert.equal(db.row(committed, 'hours(deadline), read_based'), '74|t');
  assert.equal(db.row(interrupted, 'hours(deadline), read_based'), '168|f');
  db.at(74);
  const resumed = db.connect('b_phone');
  assert.deepEqual(await inbox(resumed), [interrupted]);
  db.at("t(168) - interval '1 minute'");
  db.restart();
  assert.deepEqual(await inbox(db.connect('b_phone')), [interrupted]);
  db.at(168);
  assert.deepEqual(await inbox(db.connect('a_web')), []);
  assert.equal(db.sql('SELECT * FROM purge()'), '2|0');
});

test('hidden indicators still synchronize expiry without later disclosure', async (t) => {
  const db = setup(t);
  const sender = db.connect('a_phone');
  const phone = db.connect('b_phone');
  const browser = db.connect('b_web');
  const ids = [1, 2, 3, 4, 5].map((serial) => uuid7(0, serial));
  for (const id of ids) assert.equal(await send(sender, id, 'ab', id), 't');
  db.sql("SELECT link('b_web')");
  db.at(1);
  await inbox(phone);
  await inbox(browser);
  const shown = async () => Object.fromEntries((await status(sender)).map((x) => x.split('|')));

  db.at(2);
  assert.equal(await read(browser, ids[0], 2), 'recorded');
  // The browser hides indicators while the phone is offline with the old setting.
  db.at(10);
  assert.equal(await browser('SELECT set_receipts(false)'), 't');
  db.at(20);
  assert.equal(await read(phone, ids[1], 12), 'recorded');
  assert.equal(await read(phone, ids[4], 9), 'recorded');
  assert.equal((await shown())[ids[0]], 'read');
  assert.equal((await shown())[ids[1]], 'sent');
  assert.equal((await shown())[ids[4]], 'sent');

  db.at(25);
  assert.equal(await phone('SELECT set_receipts(true)'), 't');
  assert.equal((await shown())[ids[1]], 'sent');
  db.at(26);
  assert.equal(await read(phone, ids[2], 26), 'recorded');
  assert.equal((await shown())[ids[2]], 'read');
  // Turning indicators off and on between the read and its report keeps it hidden.
  db.at(28);
  assert.equal(await browser('SELECT set_receipts(false)'), 't');
  db.at(29);
  assert.equal(await browser('SELECT set_receipts(true)'), 't');
  db.at(30);
  assert.equal(await read(phone, ids[3], 27), 'recorded');
  assert.equal((await shown())[ids[3]], 'sent');
  assert.equal(await read(browser, ids[1], 13), 'kept');
  assert.equal((await shown())[ids[1]], 'sent');

  // Expiry still synchronizes. The sender can derive the hidden read time from it.
  assert.deepEqual(await sync(sender, [ids[1], ids[4]]), [`${ids[1]}|36|t`, `${ids[4]}|33|t`]);
  db.at(33);
  assert.deepEqual(await inbox(sender), ids.slice(1, 4).sort());
  db.at(36);
  assert.deepEqual(await inbox(sender), [ids[2], ids[3]].sort());
  assert.deepEqual(Object.keys(await shown()).sort(), [ids[2], ids[3]].sort());
});

test('an installation linked near expiry gets only unexpired copies and existing deadlines', async (t) => {
  const db = setup(t);
  const sender = db.connect('a_phone');
  const reader = db.connect('b_phone');
  const near = uuid7(0, 1);
  const read_ = uuid7(0, 2);
  const later = uuid7(1, 3);
  const idle = uuid7(0, 4);
  const recent = uuid7(1, 5);
  assert.equal(await send(sender, near, 'ab', 'near'), 't');
  assert.equal(await send(sender, read_, 'ab', 'read'), 't');
  assert.equal(await send(sender, idle, 'ac', 'idle'), 't');
  db.at(1);
  assert.equal(await send(sender, later, 'ab', 'later'), 't');
  assert.equal(await send(sender, recent, 'ac', 'recent'), 't');
  await inbox(reader);
  db.at(2);
  assert.equal(await read(reader, read_, 2), 'recorded');

  db.at("t(167) + interval '50 minutes'");
  assert.equal(db.sql("SELECT link('b_web')"), '2');
  const browser = db.connect('b_web');
  const store = new Store();
  store.receive(await rows(browser));
  assert.deepEqual(store.visible(167.84), [near, later].sort());
  assert.equal(db.row(near, 'hours(deadline)'), '168');
  assert.equal(db.row(later, 'hours(deadline)'), '169');
  assert.equal(await read(browser, near, "t(167) + interval '50 minutes'", 'import'), 'ignored');
  assert.equal(await read(browser, read_, 167.8), 'expired');

  // The first visible read on the new installation counts. Importing did not.
  db.at("t(167) + interval '55 minutes'");
  assert.equal(await read(browser, near, "t(167) + interval '55 minutes'"), 'recorded');
  store.readLocally(near, 167 + 55 / 60);
  assert.equal(db.row(near, "deadline = t(191) + interval '55 minutes'"), 't');

  // Linking at the unread limit queues nothing that has already expired.
  db.at(168);
  assert.equal(db.sql("SELECT link('c_web')"), '1');
  assert.deepEqual(await inbox(db.connect('c_web')), [recent]);

  // A transfer that finishes after a deadline keeps nothing past that deadline.
  db.at(169);
  assert.deepEqual(store.visible(169), [near]);
  assert.deepEqual(await inbox(browser), [near]);
  assert.deepEqual(await inbox(reader), [near]);
});

test('an idle single-message thread removes payload, then record, then stored bytes', async (t) => {
  const db = setup(t);
  const sender = db.connect('a_phone');
  const recipient = db.connect('c_phone');
  const m = uuid7(0, 1);
  const needle = Buffer.from(marker('idle-only-message'));
  assert.equal(await send(sender, m, 'ac', 'idle-only-message'), 't');
  db.at(1);
  assert.deepEqual(await inbox(recipient), [m]);
  const table = db.sql("SELECT pg_relation_filepath('messages')");
  db.sql('CHECKPOINT');
  assert.ok(scan(db.data, needle).includes(table));

  // Inaccessible from the deadline, while the record and payload remain stored.
  db.at(168);
  assert.deepEqual(await inbox(recipient), []);
  assert.deepEqual(await inbox(sender), []);
  assert.equal(db.row(m, 'envelope IS NOT NULL'), 't');

  // Purged from the database view. The old row version and WAL still hold the bytes.
  assert.equal(db.sql('SELECT * FROM purge()'), '1|0');
  assert.equal(
    db.row(m, 'envelope IS NULL, sender IS NULL, read_at IS NULL, receipt IS NULL'),
    't|t|t|t',
  );
  assert.equal(
    db.sql("SELECT count(*) FROM messages WHERE envelope IS NOT NULL OR thread = 'ab'"),
    '0',
  );
  db.sql('CHECKPOINT');
  const purged = scan(db.data, needle);
  assert.ok(purged.includes(table), 'old row version expected in the table file');
  assert.ok(purged.some((file) => file.startsWith('pg_wal/')));

  // Rewriting the table removes the old file. Recycled WAL can keep the bytes longer.
  db.sql('VACUUM FULL messages');
  db.sql('CHECKPOINT');
  const vacuumed = scan(db.data, needle);
  assert.ok(
    vacuumed.every((file) => file.startsWith('pg_wal/')),
    vacuumed.join(),
  );
  assert.ok(vacuumed.length > 0);
  const segments = [];
  for (let round = 0; round < 6 && scan(db.data, needle).length; round++) {
    db.sql('SELECT pg_switch_wal()');
    db.sql('CHECKPOINT');
    segments.push(scan(db.data, needle));
  }
  t.diagnostic('WAL files holding the payload after each switch: ' + JSON.stringify(segments));
  assert.deepEqual(scan(db.data, needle), []);
  assert.ok(!readFileSync(join(db.root, 'server.log')).includes(needle));

  // The identifier and deadline outlast the payload until no local window can remain.
  db.at("t(192) - interval '1 microsecond'");
  assert.deepEqual(await sync(recipient, [m]), [`${m}|168|f`]);
  db.at(192);
  assert.equal(db.sql('SELECT * FROM purge()'), '0|1');
  assert.equal(db.sql('SELECT count(*) FROM messages'), '0');
  assert.deepEqual(await sync(recipient, [m]), []);
});

test('retries and replays cannot resurrect a message after a purge', async (t) => {
  const db = setup(t);
  const sender = db.connect('a_phone');
  const companion = db.connect('a_web');
  const reader = db.connect('b_phone');
  const m = uuid7(0, 1);
  assert.equal(await send(sender, m, 'ab', 'original'), 't');
  db.at(10);
  assert.equal(await send(companion, m, 'ab', 'changed'), 't');
  assert.equal(await send(reader, m, 'ab', 'original'), 'f');
  assert.equal(await send(sender, m, 'ac', 'original'), 'f');
  assert.equal(db.row(m, "convert_from(envelope, 'UTF8')"), marker('original'));
  assert.equal(db.sql('SELECT count(*) FROM copies'), '3');

  // The acceptance window is the attempt time minus five minutes to 23 hours 55 minutes.
  db.at("t(24) - interval '5 minutes 1 microsecond'");
  assert.equal(await send(sender, uuid7(0, 2), 'ab', 'edge'), 't');
  db.at("t(24) - interval '5 minutes'");
  assert.equal(await send(sender, uuid7(0, 3), 'ab', 'stale'), 'f');
  assert.equal(await send(sender, uuid7(24.0833, 4), 'ab', 'early'), 'f');
  assert.equal(await send(sender, '00000000-0000-4000-8000-000000000005', 'ab', 'v4'), 'f');

  // An attempt five minutes ahead of service time, read on acceptance, gives the
  // tightest case. Its window and its earliest deadline end together.
  db.at(30);
  const fast = uuid7(30 + 5 / 60, 6);
  assert.equal(await send(sender, fast, 'ab', 'fast'), 't');
  await inbox(reader);
  assert.equal(await read(reader, fast, 30), 'recorded');
  db.at("t(54) - interval '1 microsecond'");
  assert.equal(await send(sender, fast, 'ab', 'fast'), 't');
  db.at(54);
  assert.equal(db.sql('SELECT * FROM purge()'), '1|0');
  assert.equal(await send(sender, fast, 'ab', 'fast'), 'f');
  db.at(222);
  assert.equal(db.sql('SELECT * FROM purge()'), '2|3');
  for (const id of [m, fast]) assert.equal(await send(sender, id, 'ab', 'replay'), 'f');
  assert.equal(db.sql('SELECT count(*) FROM messages'), '0');
});

test('a restored backup fails closed and keeps the payload until the backup is deleted', async (t) => {
  const db = setup(t);
  const sender = db.connect('a_phone');
  const reader = db.connect('b_phone');
  const m = uuid7(0, 1);
  const needle = Buffer.from(marker('backup')).toString('hex');
  assert.equal(await send(sender, m, 'ab', 'backup'), 't');
  db.at(1);
  const senderStore = new Store();
  const readerStore = new Store();
  const companionStore = new Store();
  senderStore.receive(await rows(sender));
  readerStore.receive(await rows(reader));
  companionStore.receive(await rows(db.connect('a_web')));
  db.at(50);
  const backup = join(db.root, 'backup.sql');
  db.tool('pg_dump', '-d', 'postgres', '-f', backup);
  assert.ok(readFileSync(backup, 'utf8').includes(needle));

  db.at(60);
  assert.equal(await read(reader, m, 60), 'recorded');
  readerStore.readLocally(m, 60);
  senderStore.reconcile(await sync(sender, [m]));
  db.at(90);
  assert.equal(db.sql('SELECT * FROM purge()'), '1|0');

  db.sql('CREATE DATABASE restored');
  db.tool('psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-d', 'restored', '-f', backup);
  db.at(100, 'restored');
  // Serving the snapshot directly would revive the purged message with its old deadline.
  const naive = db.connect('b_phone', 'restored');
  assert.deepEqual(await inbox(naive), [m]);
  assert.equal(
    db.sql(
      `SELECT hours(deadline), read_based FROM messages WHERE id = '${m}'`,
      'operator',
      'restored',
    ),
    '168|f',
  );

  assert.equal(db.sql('SELECT reopen_after_restore(t(100))', 'operator', 'restored'), '1');
  assert.deepEqual(await inbox(naive), []);
  assert.deepEqual(await status(db.connect('a_phone', 'restored')), []);
  assert.equal(
    db.sql('SELECT count(*) FROM messages WHERE envelope IS NOT NULL', 'operator', 'restored'),
    '0',
  );
  // Clients keep the shorter deadline they already learned. Restored metadata cannot
  // extend it. A client that missed the read before the restore never learns hour 84.
  const restoredSync = await sync(naive, [m]);
  assert.deepEqual(restoredSync, [`${m}|168|f`]);
  for (const store of [readerStore, senderStore, companionStore]) store.reconcile(restoredSync);
  assert.deepEqual(readerStore.visible(100), []);
  assert.deepEqual(senderStore.visible(100), []);
  assert.deepEqual(companionStore.visible(100), [m]);
  assert.deepEqual(companionStore.visible(168), []);

  // The snapshot is itself a copy. It keeps the payload until the backup is destroyed.
  assert.ok(readFileSync(backup, 'utf8').includes(needle));
  rmSync(backup);
  assert.equal(existsSync(backup), false);
});
