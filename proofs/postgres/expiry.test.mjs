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
  list(
    await connection(
      'SELECT id, hours(accepted), hours(deadline), read_based FROM inbox() ORDER BY id',
    ),
  );
const sync = async (connection, ids) =>
  list(
    await connection(
      `SELECT id, hours(deadline), read_based, cleared
       FROM sync(ARRAY['${ids.join("','")}']::uuid[])`,
    ),
  );
const status = async (connection) => list(await connection('SELECT id, state FROM status()'));

// Reference reconciliation for one installation's local copies. A real client must
// enforce the same rules in protected platform storage, which this proof does not cover.
// Each copy keeps the shared deadline with its basis. An unread deadline can be replaced
// once by a read-based one, unless the service already cleared the row and this
// installation has no read of its own before the unread limit. After that, deadlines only
// shorten. A copy this installation displayed before the unread limit keeps 168 hours from
// its own read, capped by any read-based shared deadline.
class Store {
  items = new Map();
  // Local reads not yet reported: only an ID and a time, kept after the text is retired.
  pending = new Map();
  // A stale delivery cannot restore a deleted copy. No valid copy can survive
  // acceptance plus 336 hours, so the marker and pending metadata are bounded.
  retired = new Map();
  retire(id, item) {
    this.retired.set(id, item.accepted + 336);
    this.items.delete(id);
  }
  update(item, deadline, readBased, cleared) {
    if (readBased && !item.readBased) {
      const extend = !cleared || this.ownWindow(item) !== undefined;
      item.shared = extend ? deadline : Math.min(item.shared, deadline);
      item.readBased = true;
    } else if (readBased || !item.readBased) {
      // A restored unread deadline never replaces a read-based one already learned.
      item.shared = Math.min(item.shared, deadline);
    }
  }
  receive(lines, now) {
    this.visible(now);
    for (const line of lines) {
      const [id, accepted, deadline, basis] = line.split('|');
      if (this.retired.has(id) || now >= +accepted + 336) continue;
      const current = this.items.get(id);
      if (current) this.update(current, +deadline, basis === 't', false);
      else this.items.set(id, { accepted: +accepted, shared: +deadline, readBased: basis === 't' });
    }
    this.visible(now);
  }
  readLocally(id, hours) {
    const item = this.items.get(id);
    if (!item || item.read !== undefined || hours >= this.deadline(item)) return;
    item.read = hours;
    this.pending.set(id, hours);
  }
  ownWindow(item) {
    return item.read !== undefined && item.read < item.accepted + 168 ? item.read + 168 : undefined;
  }
  // IDs the service no longer reports are deleted, along with any pending report.
  reconcile(lines, now) {
    this.visible(now);
    const known = new Map(lines.map((line) => [line.split('|')[0], line.split('|')]));
    for (const id of this.pending.keys()) if (!known.has(id)) this.pending.delete(id);
    for (const [id, item] of this.items) {
      const update = known.get(id);
      if (!update) this.retire(id, item);
      else this.update(item, +update[1], update[2] === 't', update[3] === 't');
    }
    this.visible(now);
  }
  deadline(item) {
    const own = this.ownWindow(item);
    if (own === undefined) return item.shared;
    return item.readBased ? Math.min(own, item.shared) : own;
  }
  visible(now) {
    for (const [id, item] of this.items) if (now >= this.deadline(item)) this.retire(id, item);
    for (const [id, until] of this.retired) {
      if (now < until) continue;
      this.retired.delete(id);
      this.pending.delete(id);
    }
    return [...this.items.keys()].sort();
  }
  // Send pending reads. Every answer is final, so each is reported once.
  async report(connection) {
    const answers = [];
    for (const [id, hours] of this.pending) {
      answers.push(await read(connection, id, hours));
      this.pending.delete(id);
    }
    return answers;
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
  for (const operator of [
    'purge()',
    'link(name)',
    'reopen_after_restore(timestamptz)',
    'clear(timestamptz,uuid)',
  ]) {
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
  assert.equal(db.row(m, 'read_based, hours(deadline)'), 'f|168');
  assert.deepEqual(await status(sender), [`${m}|sent`]);

  // A device clock up to five minutes fast is clamped to service time. Beyond that it fails.
  assert.equal(await read(reader, m, "t(1) + interval '5 minutes 1 second'"), 'future');
  assert.equal(await read(reader, m, "t(1) + interval '4 minutes'"), 'recorded');
  assert.equal(db.row(m, 'hours(deadline), read_based, receipt'), '169|t|t');
  assert.equal(await read(reader, m, 1), 'kept');
  db.at(2);
  assert.equal(await read(reader, m, 2), 'kept');
  assert.deepEqual(await status(sender), [`${m}|read`]);
  assert.deepEqual(await status(companion), [`${m}|read`]);

  db.sql("UPDATE installations SET state = 'retired' WHERE device = 'b_phone'");
  assert.equal(await read(reader, m, 0.9), 'denied');
  assert.deepEqual(await inbox(reader), []);
  assert.deepEqual(await sync(reader, [m]), []);
  assert.equal(db.row(m, 'hours(deadline)'), '169');
  // After expiry an outsider still cannot learn that the message existed.
  db.at(169);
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
  db.at("t(168) - interval '1 microsecond'");
  assert.deepEqual(await visible(), Array(3).fill([unread, seen]));
  assert.deepEqual(await status(sender), [`${unread}|sent`, `${seen}|read`]);
  for (const time of [168, "t(168) + interval '1 microsecond'"]) {
    db.at(time);
    assert.deepEqual(await visible(), Array(3).fill([seen]));
    assert.deepEqual(await status(sender), [`${seen}|read`]);
    // A read at the unread limit itself is too late, and the sender's reports stay too late.
    assert.equal(await read(reader, unread, 168), 'expired');
    assert.equal(await read(sender, unread, 167), 'expired');
  }
  db.at("t(178) - interval '1 microsecond'");
  assert.deepEqual(await visible(), Array(3).fill([seen]));
  for (const time of [178, "t(178) + interval '1 microsecond'"]) {
    db.at(time);
    assert.deepEqual(await visible(), [[], [], []]);
    assert.deepEqual(await status(sender), []);
    assert.equal(await read(reader, seen, 9), 'expired');
  }

  // Expired text is unreachable but still stored until the purge runs.
  db.at(188);
  assert.deepEqual(await visible(), [[], [], []]);
  assert.equal(db.sql('SELECT count(*) FROM messages WHERE envelope IS NOT NULL'), '2');
  assert.equal(db.sql('SELECT * FROM purge()'), '2|0');
  // Only the recipient's fetch of the unread message remains, for a late read report.
  assert.equal(
    db.sql('SELECT message, device, hours(fetched) FROM copies'),
    `${unread}|b_phone|10`,
  );
  assert.deepEqual(
    await sync(reader, [seen, unread]),
    [`${seen}|178|t|t`, `${unread}|168|f|t`].sort(),
  );
  db.at("t(336) - interval '1 microsecond'");
  assert.equal(db.sql('SELECT * FROM purge()'), '0|0');
  db.at(336);
  assert.equal(db.sql('SELECT * FROM purge()'), '0|2');
  assert.equal(db.sql('SELECT count(*) FROM copies'), '0');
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
  // Reported after the limit, before the purge: the read counts for expiry only.
  db.at(168.5);
  assert.equal(await read(reader, late, 167), 'recorded');
  for (const device of [sender, companion, reader]) {
    assert.deepEqual(await inbox(device), [online, delayed].sort());
  }
  assert.deepEqual(await status(sender), [`${online}|read`, `${delayed}|read`].sort());
  assert.equal(
    db.row(late, 'hours(deadline), read_based, cleared, envelope IS NULL, receipt IS NULL'),
    '335|t|t|t|t',
  );
  assert.equal(await send(sender, late, 'ab', 'late'), 'f');
  assert.equal(db.sql('SELECT * FROM purge()'), '0|0');

  db.at("t(334) - interval '1 microsecond'");
  assert.deepEqual(await inbox(companion), [online, delayed].sort());
  db.at(334);
  assert.deepEqual(await inbox(companion), [online]);
  db.at("t(335) - interval '1 microsecond'");
  assert.deepEqual(await inbox(reader), [online]);
  db.at(335);
  for (const device of [sender, companion, reader]) assert.deepEqual(await inbox(device), []);
  assert.equal(db.sql('SELECT * FROM purge()'), '2|0');
  assert.deepEqual(await sync(sender, [online, delayed, late]), [
    ...[`${online}|335|t|t`, `${delayed}|334|t|t`, `${late}|335|t|t`].sort(),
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
  senderStore.receive(await rows(sender), 1);
  readerStore.receive(await rows(reader), 1);

  // The phone loses its connection and shows the conversation at hour 167.
  readerStore.readLocally(m, 167);
  db.at(168);
  assert.equal(db.sql('SELECT * FROM purge()'), '1|0');
  senderStore.reconcile(await sync(sender, [m]), 168);
  assert.deepEqual(senderStore.visible(168), []);

  // The late report sets the shared deadline but restores no access.
  db.at(170);
  assert.deepEqual(await readerStore.report(reader), ['recorded']);
  assert.equal(
    db.row(m, 'envelope IS NULL, cleared, receipt IS NULL, hours(deadline), read_based'),
    't|t|t|335|t',
  );
  assert.deepEqual(await inbox(reader), []);
  assert.deepEqual(await inbox(sender), []);
  assert.deepEqual(await status(sender), []);
  assert.equal(await send(sender, m, 'ab', 'offline'), 'f');
  assert.equal(db.sql("SELECT link('b_web')"), '0');
  senderStore.reconcile(await sync(sender, [m]), 170);
  assert.deepEqual(senderStore.visible(170), []);
  readerStore.reconcile(await sync(reader, [m]), 170);
  assert.deepEqual(readerStore.visible(170), [m]);
  assert.deepEqual(readerStore.visible(334.99), [m]);
  assert.deepEqual(readerStore.visible(335), []);
  assert.equal(db.sql('SELECT count(*) FROM messages WHERE envelope IS NOT NULL'), '0');

  db.at(336);
  assert.equal(db.sql('SELECT * FROM purge()'), '0|1');
  assert.deepEqual(await sync(reader, [m]), []);
});

test('two offline final-hour reads reported after the purge keep only local copies', async (t) => {
  for (const phoneFirst of [true, false]) {
    const db = setup(t);
    const sender = db.connect('a_phone');
    const companion = db.connect('a_web');
    const phone = db.connect('b_phone');
    const browser = db.connect('b_web');
    const m = uuid7(0, 1);
    assert.equal(db.sql("SELECT link('b_web')"), '0');
    assert.equal(await send(sender, m, 'ab', 'final-hour'), 't');
    db.at(1);
    const [senderStore, companionStore, phoneStore, browserStore] = [1, 2, 3, 4].map(
      () => new Store(),
    );
    senderStore.receive(await rows(sender), 1);
    companionStore.receive(await rows(companion), 1);
    phoneStore.receive(await rows(phone), 1);
    browserStore.receive(await rows(browser), 1);

    // Both recipient installations show the message while offline in the final hours.
    browserStore.readLocally(m, 166);
    phoneStore.readLocally(m, 167);
    db.at(168);
    assert.equal(db.sql('SELECT * FROM purge()'), '1|0');
    senderStore.reconcile(await sync(sender, [m]), 168);
    assert.deepEqual(senderStore.visible(168), []);
    // Bounded eligibility metadata: the recipients' first fetch times, and nothing else.
    assert.equal(
      db.sql('SELECT device, hours(fetched) FROM copies ORDER BY device'),
      'b_phone|1\nb_web|1',
    );
    assert.equal(db.row(m, 'cleared, read_based, hours(deadline)'), 't|f|168');

    db.at(169);
    const [first, second] = phoneFirst
      ? [
          [phoneStore, phone],
          [browserStore, browser],
        ]
      : [
          [browserStore, browser],
          [phoneStore, phone],
        ];
    assert.deepEqual(await first[0].report(first[1]), ['recorded']);
    assert.deepEqual(await second[0].report(second[1]), [phoneFirst ? 'recorded' : 'kept']);
    assert.equal(
      db.row(
        m,
        'hours(deadline), read_based, cleared, envelope IS NULL, sender IS NULL, receipt IS NULL',
      ),
      '334|t|t|t|t|t',
    );
    for (const connection of [sender, companion, phone, browser]) {
      assert.deepEqual(await inbox(connection), []);
      assert.deepEqual(await status(connection), []);
    }
    assert.equal(await send(companion, m, 'ab', 'final-hour'), 'f');
    assert.equal(db.sql('SELECT count(*) FROM copies WHERE fetched IS NULL'), '0');

    // Both readers shorten to the earliest read. Nobody else extends past hour 168,
    // including a companion that was offline and one whose clock lags.
    const lines = await sync(phone, [m]);
    assert.deepEqual(lines, [`${m}|334|t|t`]);
    for (const store of [senderStore, companionStore, phoneStore, browserStore]) {
      store.reconcile(lines, 169);
    }
    const lagging = new Store();
    lagging.receive([`${m}|0|168|f`], 1);
    lagging.reconcile(lines, 167.95);
    assert.deepEqual(lagging.visible(167.95), [m]);
    assert.deepEqual(lagging.visible(168), []);
    assert.deepEqual(senderStore.visible(169), []);
    assert.deepEqual(companionStore.visible(169), []);
    for (const store of [phoneStore, browserStore]) {
      assert.deepEqual(store.visible(334 - 1e-9), [m]);
      assert.deepEqual(store.visible(334), []);
    }

    db.at(334);
    assert.equal(await read(phone, m, 165), 'expired');
    assert.equal(db.sql('SELECT * FROM purge()'), '0|0');
    assert.equal(db.sql('SELECT count(*) FROM copies'), '0');
    db.at(336);
    assert.equal(db.sql('SELECT * FROM purge()'), '0|1');
    assert.deepEqual(await sync(phone, [m]), []);
  }
});

test('a recipient that retired its text still reports an earlier read as expiry only', async (t) => {
  const db = setup(t);
  const sender = db.connect('a_phone');
  const phone = db.connect('b_phone');
  const browser = db.connect('b_web');
  const m = uuid7(0, 1);
  assert.equal(db.sql("SELECT link('b_web')"), '0');
  assert.equal(await send(sender, m, 'ab', 'retired'), 't');
  db.at(0.5);
  const [senderStore, phoneStore, browserStore] = [1, 2, 3].map(() => new Store());
  senderStore.receive(await rows(sender), 0.5);
  phoneStore.receive(await rows(phone), 0.5);
  browserStore.receive(await rows(browser), 0.5);

  // The phone shows the message offline at hour 1 and stays offline. Its own window
  // outlasts the unread limit, and it retires the text at hour 169.
  phoneStore.readLocally(m, 1);
  assert.deepEqual(phoneStore.visible(169 - 1e-9), [m]);
  assert.deepEqual(phoneStore.visible(169), []);
  assert.deepEqual([...phoneStore.pending], [[m, 1]]);

  db.at(170);
  // The service never learned of the read. Its unread limit ended access at hour 168.
  assert.deepEqual(await rows(phone), []);
  // A stale delivery cannot revive the retired text.
  phoneStore.receive([`${m}|0|168|f`], 170);
  assert.deepEqual(phoneStore.visible(170), []);
  assert.deepEqual([...phoneStore.pending], [[m, 1]]);
  assert.deepEqual(await inbox(browser), []);
  assert.deepEqual(await status(sender), []);
  assert.equal(db.sql('SELECT count(*) FROM copies'), '4');
  assert.deepEqual(await phoneStore.report(phone), ['recorded']);
  assert.equal(
    db.row(m, 'hours(deadline), read_based, cleared, envelope IS NULL, receipt IS NULL'),
    '169|t|t|t|t',
  );
  assert.equal(db.sql('SELECT count(*) FROM copies'), '0');
  assert.deepEqual(await status(sender), []);
  assert.deepEqual(await inbox(browser), []);
  assert.equal(await read(browser, m, 29), 'expired');
  for (const [store, connection] of [
    [senderStore, sender],
    [browserStore, browser],
  ]) {
    store.reconcile(await sync(connection, [m]), 170);
    assert.deepEqual(store.visible(170), []);
  }
});

test('local copies keep the basis of imported and synchronized deadlines', async (t) => {
  const db = setup(t);
  const sender = db.connect('a_phone');
  const phone = db.connect('b_phone');
  const early = uuid7(0, 1);
  const final = uuid7(0, 2);
  assert.equal(await send(sender, early, 'ab', 'early'), 't');
  assert.equal(await send(sender, final, 'ab', 'final'), 't');
  db.at(1);
  const senderStore = new Store();
  senderStore.receive(await rows(sender), 1);
  await inbox(phone);
  assert.equal(await read(phone, early, 1), 'recorded');

  // A browser linked later imports the read-based deadline. Its own later read cannot
  // extend it.
  db.at(2);
  assert.equal(db.sql("SELECT link('b_web')"), '2');
  const browser = db.connect('b_web');
  const browserStore = new Store();
  const imported = await rows(browser);
  assert.deepEqual(imported, [`${early}|0|169|t`, `${final}|0|168|f`].sort());
  browserStore.receive(imported, 2);
  browserStore.readLocally(early, 20);

  // A sender that learns of an in-time read at hour 167 keeps its copy until 335.
  db.at(167);
  assert.equal(await read(phone, final, 167), 'recorded');
  db.at(167.5);
  senderStore.reconcile(await sync(sender, [early, final]), 167.5);
  browserStore.reconcile(await sync(browser, [early, final]), 167.5);
  for (const store of [senderStore, browserStore]) {
    assert.deepEqual(store.visible(169 - 1e-9), [early, final].sort());
    assert.deepEqual(store.visible(169), [final]);
    assert.deepEqual(store.visible(335 - 1e-9), [final]);
    assert.deepEqual(store.visible(335), []);
  }
});

test('a fresh subscriber can fetch a late extension but retired local copies stay gone', async (t) => {
  const db = setup(t);
  const sender = db.connect('a_phone');
  const reader = db.connect('b_phone');
  const m = uuid7(0, 1);
  assert.equal(await send(sender, m, 'ab', 'extended'), 't');
  db.at(1);
  const prior = await rows(sender);
  const old = new Store();
  const cold = new Store();
  old.receive(prior, 1);
  cold.receive(prior, 1);
  await inbox(reader);
  db.at(167);
  assert.equal(await read(reader, m, 167), 'recorded');
  assert.deepEqual(old.visible(168), []);
  db.at(169);
  const later = await rows(sender);
  assert.deepEqual(later, [`${m}|0|335|t`]);
  for (const store of [old, cold]) {
    store.receive(later, 169);
    store.reconcile(await sync(sender, [m]), 169);
    assert.deepEqual(store.visible(169), []);
    assert.deepEqual([...store.retired], [[m, 336]]);
    assert.deepEqual(store.visible(336), []);
    assert.equal(store.retired.size, 0);
  }
  assert.equal(db.sql("SELECT link('b_web')"), '1');
  const fresh = new Store();
  fresh.receive(await rows(db.connect('b_web')), 169);
  assert.deepEqual(fresh.visible(169), [m]);
  assert.deepEqual(fresh.visible(335), []);
});

test('a repeated fetch applies an earlier read deadline without a separate sync', async (t) => {
  const db = setup(t);
  const sender = db.connect('a_phone');
  const reader = db.connect('b_phone');
  const store = new Store();
  const m = uuid7(0, 1);
  assert.equal(await send(sender, m, 'ab', 'refresh'), 't');
  db.at(0.5);
  const original = await rows(sender);
  store.receive(original, 0.5);
  await inbox(reader);
  db.at(1);
  assert.equal(await read(reader, m, 1), 'recorded');
  db.at(2);
  store.receive(await rows(sender), 2);
  store.receive(original, 2);
  assert.deepEqual(store.visible(169 - 1e-9), [m]);
  assert.deepEqual(store.visible(169), []);
});

test('a default-on account reports a first-minute read before any toggle', async (t) => {
  const db = setup(t);
  const sender = db.connect('a_phone');
  const reader = db.connect('b_phone');
  const m = uuid7(0, 1);
  assert.equal(await send(sender, m, 'ab', 'first-minute'), 't');
  await inbox(reader);
  const minute = "t(0) + interval '1 minute'";
  db.at(minute);
  assert.equal(await read(reader, m, minute), 'recorded');
  assert.deepEqual(await status(sender), [`${m}|read`]);
});

test('an indicator stays hidden for reads near a setting change', async (t) => {
  const db = setup(t);
  const sender = db.connect('a_phone');
  const phone = db.connect('b_phone');
  const browser = db.connect('b_web');
  const ids = [1, 2, 3, 4].map((serial) => uuid7(0, serial));
  for (const id of ids) assert.equal(await send(sender, id, 'ab', id), 't');
  db.sql("SELECT link('b_web')");
  db.at(1);
  await inbox(phone);
  const shown = async () => Object.fromEntries((await status(sender)).map((x) => x.split('|')));

  // Off at hour 2. The phone reads offline at hour 3, when the browser turns them on.
  db.at(2);
  assert.equal(await browser('SELECT set_receipts(false)'), 't');
  db.at(3);
  assert.equal(await browser('SELECT set_receipts(true)'), 't');
  db.at(4);
  assert.equal(await read(phone, ids[0], 3), 'recorded');
  // A device clock may run five minutes fast, so a read reported up to five minutes
  // after the change may have happened before it.
  assert.equal(await read(phone, ids[1], 3 + 5 / 60), 'recorded');
  assert.equal(await read(phone, ids[2], "t(3) + interval '5 minutes 1 millisecond'"), 'recorded');
  assert.deepEqual(await shown(), {
    [ids[0]]: 'sent',
    [ids[1]]: 'sent',
    [ids[2]]: 'read',
    [ids[3]]: 'sent',
  });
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
  phoneStore.receive(await rows(phone), 1);
  browserStore.receive(await rows(browser), 1);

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
  assert.equal(db.row(ids[0], 'hours(deadline)'), '258');
  assert.equal(db.row(ids[1], 'hours(deadline)'), '258');

  // The browser reads online. The phone read earlier offline and reports later.
  assert.equal(await read(browser, ids[2], 100), 'recorded');
  browserStore.readLocally(ids[2], 100);
  phoneStore.readLocally(ids[2], 90);
  assert.equal(await read(browser, ids[3], 100), 'recorded');
  db.at(250);
  assert.equal(await read(phone, ids[3], 80), 'recorded');
  assert.deepEqual(await inbox(sender), ids.slice(0, 3).sort());
  db.at(252);
  assert.equal(await read(phone, ids[2], 90), 'recorded');
  assert.equal(db.row(ids[2], 'hours(deadline)'), '258');

  // A browser restored from stale storage at hour 262 still believes hour 268.
  db.at(262);
  assert.deepEqual(await inbox(browser), []);
  assert.equal(browserStore.visible(262).includes(ids[2]), true);
  browserStore.reconcile(await sync(browser, ids), 262);
  phoneStore.reconcile(await sync(phone, ids), 262);
  assert.deepEqual(browserStore.visible(262), []);
  assert.deepEqual(phoneStore.visible(262), []);
  // The report at hour 250 of a read at hour 80 already cleared that row.
  assert.equal(db.row(ids[3], 'cleared, receipt IS NULL'), 't|t');
  assert.equal(db.sql('SELECT * FROM purge()'), '3|0');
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

  assert.equal(db.row(committed, 'hours(deadline), read_based'), '218|t');
  assert.equal(db.row(interrupted, 'hours(deadline), read_based'), '168|f');
  db.at(100);
  const resumed = db.connect('b_phone');
  assert.deepEqual(await inbox(resumed), [committed, interrupted].sort());
  db.at("t(168) - interval '1 minute'");
  db.restart();
  assert.deepEqual(await inbox(db.connect('b_phone')), [committed, interrupted].sort());
  db.at(168);
  assert.deepEqual(await inbox(db.connect('a_web')), [committed]);
  db.at(218);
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
  assert.deepEqual(await sync(sender, [ids[1], ids[4]]), [
    `${ids[1]}|180|t|f`,
    `${ids[4]}|177|t|f`,
  ]);
  db.at(177);
  assert.deepEqual(await inbox(sender), ids.slice(1, 4).sort());
  db.at(180);
  assert.deepEqual(await inbox(sender), [ids[2], ids[3]].sort());
  assert.deepEqual(Object.keys(await shown()).sort(), [ids[2], ids[3]].sort());
});

test('an installation linked near expiry gets only unexpired copies and existing deadlines', async (t) => {
  const db = setup(t);
  const sender = db.connect('a_phone');
  const reader = db.connect('b_phone');
  const near = uuid7(0, 1);
  const read_ = uuid7(-10, 2);
  const later = uuid7(1, 3);
  const idle = uuid7(0, 4);
  const recent = uuid7(1, 5);
  // A read always lasts a week from the read, so only an earlier message has expired.
  db.at(-10);
  assert.equal(await send(sender, read_, 'ab', 'read'), 't');
  db.at(-9);
  await inbox(reader);
  assert.equal(await read(reader, read_, -9), 'recorded');
  db.at(0);
  assert.equal(await send(sender, near, 'ab', 'near'), 't');
  assert.equal(await send(sender, idle, 'ac', 'idle'), 't');
  db.at(1);
  assert.equal(await send(sender, later, 'ab', 'later'), 't');
  assert.equal(await send(sender, recent, 'ac', 'recent'), 't');
  await inbox(reader);

  db.at("t(167) + interval '50 minutes'");
  assert.equal(db.sql("SELECT link('b_web')"), '2');
  const browser = db.connect('b_web');
  const store = new Store();
  store.receive(await rows(browser), 167 + 50 / 60);
  assert.deepEqual(store.visible(167.84), [near, later].sort());
  assert.equal(db.row(near, 'hours(deadline)'), '168');
  assert.equal(db.row(later, 'hours(deadline)'), '169');
  assert.equal(await read(browser, near, "t(167) + interval '50 minutes'", 'import'), 'ignored');
  assert.equal(await read(browser, read_, 167.8), 'expired');

  // The first visible read on the new installation counts. Importing did not.
  db.at("t(167) + interval '55 minutes'");
  assert.equal(await read(browser, near, "t(167) + interval '55 minutes'"), 'recorded');
  store.readLocally(near, 167 + 55 / 60);
  assert.equal(db.row(near, "deadline = t(335) + interval '55 minutes'"), 't');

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
  assert.equal(db.row(m, 'envelope IS NULL, sender IS NULL, cleared, receipt IS NULL'), 't|t|t|t');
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
  db.at("t(336) - interval '1 microsecond'");
  assert.deepEqual(await sync(recipient, [m]), [`${m}|168|f|t`]);
  db.at(336);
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
  assert.equal(await send(companion, m, 'ab', 'changed'), 'f');
  assert.equal(await send(companion, m, 'ab', 'original'), 't');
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

  // An attempt five minutes ahead of service time, read on acceptance, has the shortest
  // lifetime. Its acceptance window still closes long before its deadline.
  db.at(30);
  const fast = uuid7(30 + 5 / 60, 6);
  assert.equal(await send(sender, fast, 'ab', 'fast'), 't');
  await inbox(reader);
  assert.equal(await read(reader, fast, 30), 'recorded');
  assert.equal(db.row(fast, 'hours(deadline)'), '198');
  db.at("t(54) - interval '1 microsecond'");
  assert.equal(await send(sender, fast, 'ab', 'fast'), 't');
  db.at(54);
  assert.equal(await send(sender, fast, 'ab', 'fast'), 'f');
  // The other two messages were never read and expired at their unread limits.
  db.at(198);
  assert.equal(db.sql('SELECT * FROM purge()'), '3|0');
  assert.equal(await send(sender, fast, 'ab', 'fast'), 'f');
  db.at(366);
  assert.equal(db.sql('SELECT * FROM purge()'), '0|3');
  for (const id of [m, fast]) assert.equal(await send(sender, id, 'ab', 'replay'), 'f');
  assert.equal(db.sql('SELECT count(*) FROM messages'), '0');
});

test('a restored backup fails closed and keeps the payload until the backup is deleted', async (t) => {
  const db = setup(t);
  const sender = db.connect('a_phone');
  const phone = db.connect('b_phone');
  const m = uuid7(0, 1);
  const needle = Buffer.from(marker('backup')).toString('hex');
  assert.equal(db.sql("SELECT link('b_web')"), '0');
  assert.equal(await send(sender, m, 'ab', 'backup'), 't');
  const web = db.connect('b_web');
  db.at(1);
  const senderStore = new Store();
  const phoneStore = new Store();
  const webStore = new Store();
  senderStore.receive(await rows(sender), 1);
  phoneStore.receive(await rows(phone), 1);
  webStore.receive(await rows(web), 1);

  // The phone reads offline at hour 2. The browser reads online at hour 60.
  phoneStore.readLocally(m, 2);
  db.at(60);
  assert.equal(await read(web, m, 60), 'recorded');
  webStore.readLocally(m, 60);
  webStore.reconcile(await sync(web, [m]), 60);
  db.at(70);
  const backup = join(db.root, 'backup.sql');
  db.tool('pg_dump', '-d', 'postgres', '-f', backup);
  assert.ok(readFileSync(backup, 'utf8').includes(needle));

  // The earlier offline read arrives after the snapshot and ends access at hour 170.
  db.at(175);
  assert.deepEqual(await phoneStore.report(phone), ['recorded']);
  assert.equal(db.row(m, 'hours(deadline), cleared, envelope IS NULL'), '170|t|t');
  assert.equal(db.sql('SELECT * FROM purge()'), '0|0');
  senderStore.reconcile(await sync(sender, [m]), 175);

  db.sql('CREATE DATABASE restored');
  db.tool('psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-d', 'restored', '-f', backup);
  db.at(180, 'restored');
  // Serving the snapshot directly would revive the purged message with its old deadline.
  const naive = db.connect('b_phone', 'restored');
  assert.deepEqual(await inbox(naive), [m]);
  assert.equal(
    db.sql(
      `SELECT hours(deadline), read_based FROM messages WHERE id = '${m}'`,
      'operator',
      'restored',
    ),
    '228|t',
  );

  assert.equal(db.sql('SELECT reopen_after_restore(t(180))', 'operator', 'restored'), '1');
  assert.deepEqual(await inbox(naive), []);
  assert.deepEqual(await status(db.connect('a_phone', 'restored')), []);
  assert.equal(
    db.sql('SELECT count(*) FROM messages WHERE envelope IS NOT NULL', 'operator', 'restored'),
    '0',
  );
  // Nothing in the reopened snapshot can be linked, fetched or read again, even after
  // the browser is approved again.
  db.sql(
    "UPDATE installations SET state = 'pending' WHERE device = 'b_web'",
    'operator',
    'restored',
  );
  assert.equal(db.sql("SELECT link('b_web')", 'operator', 'restored'), '0');
  const browser = db.connect('b_web', 'restored');
  assert.deepEqual(await inbox(browser), []);
  assert.equal(await read(naive, m, 179), 'expired');
  assert.equal(await read(browser, m, 179), 'expired');
  assert.equal(await send(db.connect('a_web', 'restored'), m, 'ab', 'backup'), 'f');
  assert.equal(
    db.sql(
      `SELECT hours(deadline), read_based, cleared, receipt IS NULL FROM messages
       WHERE id = '${m}'`,
      'operator',
      'restored',
    ),
    '228|t|t|t',
  );
  // Clients keep the shorter deadline they already learned. Restored metadata cannot
  // extend it. A client that missed the earlier read before the restore never learns
  // hour 170.
  const restoredSync = await sync(naive, [m]);
  assert.deepEqual(restoredSync, [`${m}|228|t|t`]);
  for (const store of [phoneStore, senderStore, webStore]) {
    store.reconcile(restoredSync, 180);
  }
  assert.deepEqual(phoneStore.visible(180), []);
  assert.deepEqual(senderStore.visible(180), []);
  assert.deepEqual(webStore.visible(180), [m]);
  assert.deepEqual(webStore.visible(228), []);

  // The snapshot is itself a copy. It keeps the payload until the backup is destroyed.
  assert.ok(readFileSync(backup, 'utf8').includes(needle));
  rmSync(backup);
  assert.equal(existsSync(backup), false);
});

// Untrusted time. The operator clock is a single value. These cases step it back and
// forward and check that nothing that ended can reopen and no ID can be accepted again.
const ms = (value) => `t(0) + ${value} * interval '1 millisecond'`;
const minute = 60000;
const hourMs = 60 * minute;

test('a service clock stepped back cannot reopen access, purge or acceptance', async (t) => {
  const db = setup(t);
  const sender = db.connect('a_phone');
  const reader = db.connect('b_phone');
  const unread = uuid7(0, 1);
  const seen = uuid7(0, 2);
  assert.equal(await send(sender, unread, 'ab', 'unread'), 't');
  assert.equal(await send(sender, seen, 'ab', 'seen'), 't');
  db.at(1);
  assert.deepEqual(await inbox(reader), [unread, seen].sort());
  assert.equal(await read(reader, seen, 1), 'recorded');

  // An accidental forward step ends both, without a purge. The correction goes back.
  db.at(201);
  assert.deepEqual(await inbox(reader), []);
  assert.deepEqual(await status(sender), []);
  db.at(2);
  assert.equal(db.sql('SELECT hours(service_now())'), '201');
  assert.deepEqual(await inbox(reader), []);
  assert.deepEqual(await status(sender), []);
  assert.deepEqual(
    await sync(sender, [seen, unread]),
    [`${seen}|169|t|f`, `${unread}|168|f|f`].sort(),
  );

  // A purge during a step past hour 336 deleted both records. Stepping back must not
  // let the original IDs be accepted again inside their old acceptance window.
  db.at(401);
  assert.equal(db.sql('SELECT * FROM purge()'), '2|2');
  db.at(3);
  assert.equal(await send(sender, unread, 'ab', 'unread'), 'f');
  assert.equal(await send(sender, seen, 'ab', 'seen'), 'f');
  assert.deepEqual(await inbox(reader), []);
  assert.equal(db.sql('SELECT count(*) FROM messages'), '0');
  // The operator clock is visible, so an alert can report how far it lags.
  assert.equal(db.sql('SELECT hours(latest) - hours(now) FROM clock'), '398');
});

test('a backward step still lengthens a running window by the step in real time', async (t) => {
  // Flagged, not fixed: the service has no independent elapsed time.
  const db = setup(t);
  const sender = db.connect('a_phone');
  const reader = db.connect('b_phone');
  const m = uuid7(0, 1);
  assert.equal(await send(sender, m, 'ab', 'lengthened'), 't');
  db.at(1);
  await inbox(reader);
  assert.equal(await read(reader, m, 1), 'recorded');
  db.at(10);
  // At real hour 10 the operator clock is set back five hours and stays five hours slow.
  db.at(5);
  assert.equal(db.sql('SELECT hours(service_now())'), '10');
  assert.deepEqual(await inbox(reader), [m]);
  // Real hour 173.9: the read was 172.9 hours ago, yet the service still serves the copy.
  db.at(168.9);
  assert.deepEqual(await inbox(reader), [m]);
  assert.equal(db.row(m, 'hours(deadline)'), '169');
  db.at(169);
  assert.deepEqual(await inbox(reader), []);
});

test('a forward step ends access early for good and refuses sends while ahead', async (t) => {
  const db = setup(t);
  const sender = db.connect('a_phone');
  const reader = db.connect('b_phone');
  const seen = uuid7(0, 1);
  const unread = uuid7(0, 2);
  assert.equal(await send(sender, seen, 'ab', 'seen'), 't');
  assert.equal(await send(sender, unread, 'ab', 'unread'), 't');
  db.at(0.5);
  await inbox(reader);
  assert.equal(await read(reader, seen, 0.5), 'recorded');
  // At real hour 1 the operator clock jumps to hour 170, past both deadlines.
  db.at(170);
  assert.deepEqual(await inbox(reader), []);
  assert.equal(await send(sender, uuid7(1, 3), 'ab', 'ahead'), 'f');
  db.at(1);
  // The correction cannot reopen either copy.
  assert.deepEqual(await inbox(reader), []);
  assert.deepEqual(await status(sender), []);
  assert.equal(await send(sender, uuid7(1, 4), 'ab', 'held'), 'f');
  // Sends resume once the attempt time is within 23 h 55 min of the held service time.
  db.at(147);
  const resumed = uuid7(147, 5);
  assert.equal(await send(sender, resumed, 'ab', 'resumed'), 't');
  // Accepted at service hour 170 while the real time was 147: its unread limit is 23 hours
  // later in real time than it would have been without the step.
  assert.equal(db.row(resumed, 'hours(accepted), hours(deadline)'), '170|338');
});

test('read reports from devices five minutes ahead or behind meet both deadlines exactly', async (t) => {
  const db = setup(t);
  const sender = db.connect('a_phone');
  const reader = db.connect('b_phone');
  const ids = Array.from({ length: 6 }, (_, i) => uuid7(0, i + 1));
  for (const id of ids) assert.equal(await send(sender, id, 'ab', id), 't');
  db.at(10);
  await inbox(reader);
  const [before, at, after, fast, slow, slowAt] = ids;
  // A clock ahead by just under, exactly and just over five minutes.
  assert.equal(
    await read(reader, before, "t(10) + interval '5 minutes' - interval '1 microsecond'"),
    'recorded',
  );
  assert.equal(await read(reader, at, "t(10) + interval '5 minutes'"), 'recorded');
  assert.equal(await read(reader, after, "t(10) + interval '5 minutes 1 microsecond'"), 'future');
  for (const id of [before, at]) assert.equal(db.row(id, 'hours(deadline)'), '178');
  assert.equal(db.row(after, 'hours(deadline), read_based'), '168|f');

  // A device five minutes fast reads at its 168 h minus 1 µs, at service 167 h 55 min.
  db.at("t(168) - interval '5 minutes 1 microsecond'");
  assert.equal(await read(reader, fast, "t(168) - interval '1 microsecond'"), 'recorded');
  assert.equal(
    db.row(fast, "deadline = t(336) - interval '5 minutes 1 microsecond', cleared"),
    't|f',
  );
  // A device five minutes slow reads at its 168 h minus 1 µs and at its 168 h. Both
  // reports arrive after the unread limit. The first conveys expiry only.
  db.at("t(168) + interval '5 minutes'");
  assert.equal(await read(reader, slow, "t(168) - interval '1 microsecond'"), 'recorded');
  assert.equal(await read(reader, slowAt, 168), 'expired');
  assert.equal(
    db.row(slow, "deadline = t(336) - interval '1 microsecond', cleared, receipt IS NULL"),
    't|t|t',
  );
  assert.equal(db.row(slowAt, 'hours(deadline), cleared'), '168|f');
  assert.deepEqual(await inbox(reader), [before, at, fast].sort());
});

// The retry-window comparison. Device skew is device time minus service time. The
// ID carries the device time of the first attempt. `first` is a send that reaches the
// service for the first time on the last automatic retry. `repeat` retries, after a
// lost reply, an ID the service accepted five minutes before its attempt time and that
// was read at once, which gives the earliest possible clear.
const retryCases = {
  current: [
    [-5, 'f', 'f', 10],
    [0, 'f', 'f', 5],
    [5, 't', 't', 0],
  ],
  'client-cutoff': [
    [-5, 't', 't', 0],
    [0, 't', 't', 0],
    [5, 't', 't', 0],
  ],
  'service-window': [
    [-5, 't', 't', 0],
    [0, 't', 't', 0],
    [5, 't', 't', 0],
  ],
};

test('the retry-window options compared at five minutes of skew either way', async (t) => {
  await import('../client-expiry/retry.js');
  const { retryDecision, retryWindows } = globalThis;
  const db = setup(t);
  const sender = db.connect('a_phone');
  const reader = db.connect('b_phone');
  let base = 0;
  let serial = 0;
  const table = [];
  for (const [option, skews] of Object.entries(retryCases)) {
    db.sql(`UPDATE retry_policy SET choice = '${option}'`);
    const { client, service } = retryWindows[option];
    for (const [skewMinutes, first, repeat, gap] of skews) {
      const skew = skewMinutes * minute;
      base += 30 * hourMs;
      db.at(ms(base));
      // The repeated ID was attempted on a clock five minutes fast and accepted at once.
      const attempted = base + 5 * minute;
      const repeated = uuid7(attempted / hourMs, ++serial);
      assert.equal(await send(sender, repeated, 'ab', 'repeat'), 't');
      await inbox(reader);
      assert.equal(await read(reader, repeated, ms(base)), 'recorded');

      // Never delivered before: the attempt is stamped with the skewed device clock.
      const attempt = base + skew;
      const fresh = uuid7(attempt / hourMs, ++serial);
      const last = attempt + client - 1;
      assert.equal(retryDecision(attempt, last, last, option), 'retry');
      assert.equal(retryDecision(attempt, last + 1, last + 1, option), 'confirm');
      db.at(ms(last - skew));
      const label = `${option} at ${skewMinutes} min`;
      assert.equal(await send(sender, fresh, 'ab', 'fresh'), first, label + ' first');
      const lastRepeat = attempted + client - 1;
      db.at(ms(lastRepeat - skew));
      assert.equal(await send(sender, repeated, 'ab', 'repeat'), repeat, label + ' repeat');
      // Even the earliest clear is still days away, so every refusal is the window alone.
      assert.equal(db.row(repeated, 'cleared, deadline > service_now()'), 'f|t');
      const refused = Math.max(0, client - skew - service);
      assert.equal(refused / minute, gap, label + ' gap');
      table.push(`${label}: last retry ${(client - skew) / minute} min, gap ${gap} min`);
    }
  }
  t.diagnostic(table.join('; '));
});
