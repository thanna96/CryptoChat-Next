// Opt-in browser and service tests. One invented message in a new cluster per case.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { database } from '../postgres/cluster.mjs';
import { browser } from './browser.mjs';

const hour = 3600;
const seconds = (hours) => Math.round(hours * hour);
const epoch = 1;
// UUIDv7 timestamp 2027-01-04T00:00:00Z matches the service clock at acceptance.
const id = '01a2ddfe-e800-7000-8000-000000000001';
const body = 'Synthetic text for one idle conversation';
const preview = body.slice(0, 14);

function service(t) {
  const { load, sql } = database(t);
  load('expiry.sql');
  assert.equal(sql(`SELECT submit('${id}', 'ab', convert_to('${body}', 'UTF8'))`, 'a_phone'), 't');
  const at = (time) => sql(`UPDATE clock SET now = t(0) + ${seconds(time)} * interval '1 second'`);
  const link = () => assert.equal(sql("SELECT link('b_web')"), '1');
  const state = () =>
    sql('SELECT hours(deadline), read_based, cleared, receipt, envelope IS NOT NULL FROM messages');
  const status = () => sql('SELECT state FROM status()', 'a_phone');
  // Convert database intervals directly to seconds. A float8 round trip
  // through fractional hours can change even a one-second timestamp.
  function grant(role) {
    const row = sql(
      `SELECT json_build_object('id', id, 'accepted', extract(epoch FROM (accepted - t(0))),
       'read', CASE WHEN read_based THEN extract(epoch FROM (deadline - t(0) - interval '168 hours')) END,
       'body', convert_from(envelope, 'UTF8')) FROM inbox()`,
      role,
    );
    if (!row) return;
    const copy = JSON.parse(row);
    assert.equal(copy.id, id);
    assert.equal(copy.body, body);
    if (copy.read === null) delete copy.read;
    return { ...copy, epoch, preview: copy.body.slice(0, 14) };
  }
  function pull(role) {
    const row = sql(
      `SELECT json_build_object('id', id, 'at', extract(epoch FROM (deadline - t(0) - interval '168 hours')), 'cleared', cleared)
       FROM sync(ARRAY['${id}']::uuid[]) WHERE read_based`,
      role,
    );
    if (row) return { ...JSON.parse(row), source: 'companion' };
  }
  function submit(role, report, expected) {
    assert.equal(report.id, id);
    assert.ok(Number.isSafeInteger(report.at));
    const result = sql(
      `SELECT report_read('${id}', t(0) + ${report.at} * interval '1 second', 'thread')`,
      role,
    );
    assert.equal(result, expected);
    return { ...report, epoch, result };
  }
  return { sql, at, link, state, status, grant, pull, submit };
}

// Reuse the same rendering, IndexedDB and cold-start path as the suspension proof.
// The operator supplies a role, installation generation, time and current preference.
async function installation(t, engine, db, role) {
  const folder = await mkdtemp(join(tmpdir(), 'expiry-postgres-'));
  const app = await browser(engine, folder);
  t.after(async () => {
    try {
      await app.close();
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });
  let seq = 0;
  let disk = {};
  async function step(time, deadline, options = {}) {
    const { read, offline, restart, ack, grant, skipPull } = options;
    const input = { seq: ++seq, epoch, now: seconds(time), view: read ? 'recipient' : 'sender' };
    if (grant) input.grant = grant;
    if (!offline) {
      input.sync = {
        indicators: db.sql(`SELECT receipts FROM accounts WHERE person = '${role[0]}'`) === 't',
        read: skipPull ? undefined : db.pull(role),
        asOf: Number(db.sql('SELECT extract(epoch FROM (service_now() - t(0)))', role)),
        ack,
      };
    }
    const result = await app.run(input, restart || seq === 1 ? 'restart' : undefined, async () => {
      assert.deepEqual(await app.inspect(), disk);
      // Lost storage, or a profile restored from an older copy, before the page runs.
      if (options.wipe) await app.clear();
      if (options.restore) await app.restore(options.restore);
    });
    disk = await app.inspect();
    const label = role + ' at hour ' + time;
    const { held } = options;
    const gone = deadline == null;
    assert.equal(result.body, gone ? '' : body, label);
    assert.equal(result.preview, gone ? '' : preview, label);
    assert.equal(result.deadline, gone ? undefined : seconds(deadline), label);
    assert.equal(result.held, held || undefined, label);
    if (held) {
      // The text stays on disk but is neither rendered nor read until service time.
      assert.equal(disk.copy, undefined, label);
      assert.equal(disk.guard.parked.body, body, label);
    } else if (gone) {
      assert.equal(disk.copy, undefined, label);
      assert.ok(!JSON.stringify(disk).includes(preview), label);
    } else {
      assert.equal(disk.copy.body, body, label);
      assert.equal(disk.copy.preview, preview, label);
      assert.equal(disk.copy.id, id, label);
    }
    const expected = {};
    if (options.report != null) expected.expiry = [{ id, at: seconds(options.report) }];
    if (options.indicator) {
      expected.indicator = seconds(options.indicator === true ? time : options.indicator);
    }
    assert.deepEqual(result.events, expected, label);
    return result.events.expiry?.[0];
  }
  return { step, disk: () => disk, send: (report, expected) => db.submit(role, report, expected) };
}

for (const engine of ['chromium', 'webkit']) {
  test(engine + ' retries a retired read after losing a request and then a reply', async (t) => {
    const db = service(t);
    const reader = await installation(t, engine, db, 'b_phone');
    const sender = await installation(t, engine, db, 'a_web');
    await reader.step(0, 168, { grant: db.grant('b_phone') });
    await sender.step(0, 168, { grant: db.grant('a_web') });
    db.sql('SELECT set_receipts(false)', 'b_phone');
    await reader.step(1, 169, { offline: true, read: true });
    await reader.step(169, null, { offline: true });
    const pending = { until: 336 * hour, pendingAt: hour };
    assert.deepEqual(reader.disk().guard.retired[id], pending);

    db.at(170);
    const dropped = await reader.step(170, null, {
      restart: true,
      grant: db.grant('b_phone'),
      report: 1,
    });
    // No call to report_read. A transport handoff cannot retire the pending time.
    assert.equal(db.state(), '168|f|f||t');
    assert.deepEqual(reader.disk().guard.retired[id], pending);
    db.at(171);
    const retry = await reader.step(171, null, { restart: true, report: 1 });
    assert.deepEqual(retry, dropped);
    reader.send(retry, 'recorded'); // Committed, reply lost.
    assert.equal(db.state(), '169|t|t||f');
    assert.equal(db.status(), '');
    assert.equal(db.grant('a_web'), undefined);
    await sender.step(171, null, { restart: true });

    db.at(172);
    const repeated = await reader.step(172, null, { restart: true, report: 1 });
    const ack = reader.send(repeated, 'expired');
    await reader.step(172, null, { ack });
    assert.deepEqual(reader.disk().guard.retired[id], { until: 336 * hour });
    await reader.step(173, null, { restart: true });
    assert.equal(db.state(), '169|t|t||f');
    db.at(336);
    db.sql('SELECT * FROM purge()');
    await reader.step(336, null);
    assert.deepEqual(reader.disk().guard.retired, {});
    assert.equal(db.state(), '');
  });

  test(engine + ' preserves a one-second read when synchronizing at second 57', async (t) => {
    const db = service(t);
    const reader = await installation(t, engine, db, 'b_phone');
    const sender = await installation(t, engine, db, 'a_web');
    await reader.step(0, 168, { grant: db.grant('b_phone') });
    await sender.step(0, 168, { grant: db.grant('a_web') });
    const first = 1 / hour;
    const later = 57 / hour;
    db.at(first);
    const read = await reader.step(first, 168 + first, {
      read: true,
      report: first,
      indicator: true,
    });
    assert.equal(read.at, 1);
    const ack = reader.send(read, 'recorded');
    // At second 56 the clock itself survives a floating-point conversion,
    // so an incorrect deadline reveals a separate loss of read precision.
    db.at(56 / hour);
    await sender.step(56 / hour, 168 + first);
    assert.equal(sender.disk().copy.read, 1);
    assert.equal(sender.disk().guard.now, 56);
    db.at(later);
    await sender.step(later, 168 + first);
    assert.equal(sender.disk().copy.read, 1);
    assert.equal(sender.disk().guard.now, 57);
    await reader.step(later, 168 + first, { ack });
    db.link();
    assert.equal(db.grant('b_web').read, 1);
    db.at(168 + first);
    await sender.step(168 + first, null);
    assert.equal(db.status(), '');
  });

  test(engine + ' clears a live report only on a matching terminal response', async (t) => {
    const db = service(t);
    const reader = await installation(t, engine, db, 'b_phone');
    await reader.step(0, 168, { grant: db.grant('b_phone') });
    db.sql('SELECT set_receipts(false)', 'b_phone');
    await reader.step(1, 169, { read: true, offline: true });
    db.at(2);
    db.sql('SELECT set_receipts(true)', 'b_phone');
    const event = await reader.step(2, 169, { report: 1 });
    const lost = reader.send(event, 'recorded');
    assert.equal(db.state(), '169|t|f|f|t');
    assert.equal(db.status(), 'sent');
    for (const change of [{ epoch: 2 }, { id: 'other' }, { at: hour + 1 }, { result: 'denied' }]) {
      await reader.step(2, 169, { ack: { ...lost, ...change }, report: 1 });
      assert.equal(reader.disk().copy.pending, true);
    }
    db.at(3);
    const retry = await reader.step(3, 169, { restart: true, report: 1 });
    assert.deepEqual(retry, event);
    const ack = reader.send(retry, 'kept');
    await reader.step(3, 169, { ack });
    assert.equal(reader.disk().copy.pending, undefined);
    await reader.step(4, 169, { restart: true });
    assert.equal(db.status(), 'sent');
    await reader.step(169, null, { offline: true });
    assert.deepEqual(reader.disk().guard.retired[id], { until: 336 * hour });
  });

  test(engine + ' honors a cleared deadline despite a slow local clock', async (t) => {
    const db = service(t);
    const sender = await installation(t, engine, db, 'a_web');
    const reader = await installation(t, engine, db, 'b_phone');
    await sender.step(0, 168, { grant: db.grant('a_web') });
    await reader.step(0, 168, { grant: db.grant('b_phone') });
    await reader.step(167, 335, { offline: true, read: true });
    db.at(168);
    db.sql('SELECT * FROM purge()');
    const report = await reader.step(168, 335, { report: 167 });
    const ack = reader.send(report, 'recorded');
    assert.equal(db.state(), '335|t|t||f');
    // The sender lags the service by 90 seconds. Its unread copy has already
    // expired. The reader alone has a remaining, locally established window.
    await sender.step(167.975, null, { restart: true });
    assert.equal(sender.disk().guard.now, 168 * hour);
    await sender.step(167.975, null, { offline: true });
    await reader.step(168, 335, { ack });
    await reader.step(335, null, { offline: true });
  });

  for (const order of [
    [166, 167],
    [167, 166],
  ]) {
    test(
      engine + ' reconciles offline reads after purge in order ' + order.join(', '),
      async (t) => {
        const db = service(t);
        db.link();
        const sender = await installation(t, engine, db, 'a_web');
        const original = db.grant('a_web');
        await sender.step(0, 168, { grant: original });
        const readers = new Map();
        for (const [time, role] of [
          [166, 'b_phone'],
          [167, 'b_web'],
        ]) {
          const client = await installation(t, engine, db, role);
          await client.step(0, 168, { grant: db.grant(role) });
          await client.step(time, time + 168, { offline: true, read: true });
          readers.set(time, client);
        }
        db.at(168);
        assert.equal(db.sql('SELECT * FROM purge()'), '1|0');
        await sender.step(168, null, { offline: true });
        assert.equal(db.state(), '168|f|t||f');
        db.at(169);
        // Both upload queues are captured before either device learns the other read.
        const sent = new Map();
        for (const [time, client] of readers) {
          sent.set(time, await client.step(169, time + 168, { report: time, skipPull: true }));
        }
        const replies = new Map();
        for (const time of order) {
          const expected = time === 167 && time === order[1] ? 'kept' : 'recorded';
          replies.set(time, readers.get(time).send(sent.get(time), expected));
          assert.equal(db.state(), Math.min(time, order[0]) + 168 + '|t|t||f');
          assert.equal(db.status(), '');
          assert.equal(db.grant('b_phone'), undefined);
        }
        await sender.step(169, null, { restart: true, grant: original });
        for (const [time, client] of readers) {
          await client.step(169, 334, { restart: true, ack: replies.get(time) });
          assert.equal(client.disk().copy.read, 166 * hour);
          assert.equal(client.disk().copy.pending, undefined);
          await client.step(334, null, { offline: true });
        }
        db.at(334);
        db.sql('SELECT * FROM purge()');
        assert.equal(db.sql('SELECT count(*) FROM copies'), '0');
      },
    );
  }

  test(engine + ' shares an in-time read with the sender and a newly linked browser', async (t) => {
    const db = service(t);
    const reader = await installation(t, engine, db, 'b_phone');
    const sender = await installation(t, engine, db, 'a_web');
    const linked = await installation(t, engine, db, 'b_web');
    await sender.step(0, 168, { grant: db.grant('a_web') });
    await reader.step(0, 168, { grant: db.grant('b_phone') });
    db.at(167);
    const event = await reader.step(167, 335, { read: true, report: 167, indicator: true });
    const ack = reader.send(event, 'recorded');
    await reader.step(167, 335, { ack });
    await sender.step(167, 335);
    assert.equal(db.status(), 'read');
    assert.equal(db.state(), '335|t|f|t|t');
    db.at(169);
    db.link();
    const grant = db.grant('b_web');
    assert.equal(grant.read, 167 * hour);
    await linked.step(169, 335, { grant });
    await linked.step(170, 335, { read: true, restart: true });
    await sender.step(170, 335, { restart: true });
    assert.equal(db.state(), '335|t|f|t|t');
    db.at(335);
    assert.equal(db.grant('b_web'), undefined);
    for (const client of [reader, sender, linked]) await client.step(335, null);
    assert.equal(db.status(), '');
  });

  // Untrusted device time. Hours are the device clock unless stated otherwise.
  for (const reconnect of [10, 200]) {
    test(
      engine + ' holds a copy under a clock set back and reconnects at ' + reconnect,
      async (t) => {
        const db = service(t);
        const reader = await installation(t, engine, db, 'b_phone');
        await reader.step(0, 168, { grant: db.grant('b_phone') });
        db.at(1);
        const event = await reader.step(1, 169, { read: true, report: 1, indicator: true });
        await reader.step(1, 169, { ack: reader.send(event, 'recorded') });
        // Minutes, hours and days back while offline, across cold restarts.
        await reader.step(1 - 4 / 60, 169, { offline: true });
        await reader.step(1 - 5 / 60, 169, { offline: true });
        await reader.step(1 - 5 / 60 - 1 / hour, null, { offline: true, held: true });
        await reader.step(-2, null, { offline: true, held: true, restart: true, read: true });
        await reader.step(-47, null, { offline: true, held: true, restart: true, read: true });
        assert.equal(reader.disk().guard.now, hour);
        // At real hour 10 or 200 the device still reads hour -17.
        db.at(reconnect);
        if (reconnect < 169) {
          await reader.step(-17, 169, { restart: true, read: true });
          assert.equal(reader.disk().copy.read, hour);
          await reader.step(-16, null, { offline: true, held: true });
        } else {
          await reader.step(-17, null, { restart: true, read: true });
          assert.deepEqual(reader.disk().guard.retired[id], { until: 336 * hour });
        }
        assert.equal(db.state(), '169|t|f|t|t');
      },
    );
  }

  test(engine + ' reads under a clock set back with the service time', async (t) => {
    const db = service(t);
    const reader = await installation(t, engine, db, 'b_phone');
    await reader.step(0, 168, { grant: db.grant('b_phone') });
    db.at(5);
    await reader.step(5, 168);
    await reader.step(-43, null, { offline: true, read: true, held: true });
    db.at(6);
    const event = await reader.step(-43, 174, { read: true, report: 6, indicator: 6 });
    assert.equal(reader.send(event, 'recorded').result, 'recorded');
    assert.equal(db.state(), '174|t|f|t|t');
  });

  for (const ahead of [5, 10]) {
    test(engine + ' reports a read from a clock ' + ahead + ' minutes fast', async (t) => {
      const db = service(t);
      const reader = await installation(t, engine, db, 'b_phone');
      await reader.step(0, 168, { grant: db.grant('b_phone') });
      db.at(10);
      // Up to five minutes ahead the service clamps. Beyond, the client sends service time.
      const read = ahead > 5 ? 10 : 10 + ahead / 60;
      const event = await reader.step(10 + ahead / 60, read + 168, {
        read: true,
        report: read,
        indicator: read,
      });
      const ack = reader.send(event, 'recorded');
      assert.equal(db.state(), '178|t|f|t|t');
      // The service clamped a five-minute lead to its own time. That earlier shared read
      // now also applies locally.
      await reader.step(10 + ahead / 60, 178, { ack });
      assert.equal(reader.disk().copy.read, 10 * hour);
    });
  }

  // Service time around each deadline, device skew in minutes and whether a sync supplies
  // the service time. A slow offline clock keeps the copy up to the tolerated five minutes.
  const around = [
    [-301, false],
    [-300, false],
    [-1, true],
    [0, false],
    [299, false],
    [300, false],
  ];
  const shown = { '-5': [1, 1, 1, 1, 1, 0], 0: [1, 1, 1, 0, 0, 0], 5: [1, 0, 0, 0, 0, 0] };
  for (const deadline of [169, 168]) {
    test(
      engine + ' meets the ' + deadline + '-hour deadline at five minutes of skew',
      async (t) => {
        const db = service(t);
        const senders = new Map();
        for (const skew of [-5, 0, 5]) {
          const client = await installation(t, engine, db, 'a_web');
          await client.step(skew / 60, 168, { grant: db.grant('a_web') });
          senders.set(skew, client);
        }
        db.at(1);
        if (deadline === 169) {
          db.sql('SELECT count(*) FROM inbox()', 'b_phone');
          assert.equal(
            db.sql(`SELECT report_read('${id}', t(1), 'thread')`, 'b_phone'),
            'recorded',
          );
        }
        for (const [skew, client] of senders) await client.step(1 + skew / 60, deadline);
        for (const [index, [offset, online]] of around.entries()) {
          const at = deadline + offset / hour;
          db.at(at);
          for (const [skew, client] of senders) {
            const label = `skew ${skew} at ${offset} s`;
            const expected = shown[skew][index] ? deadline : null;
            await client.step(at + skew / 60, expected, { offline: !online }).catch((error) => {
              throw Error(label, { cause: error });
            });
          }
        }
      },
    );
  }

  test(engine + ' syncs lost and stale storage without a hidden indicator', async (t) => {
    const db = service(t);
    const reader = await installation(t, engine, db, 'b_phone');
    const sender = await installation(t, engine, db, 'a_web');
    await reader.step(0, 168, { grant: db.grant('b_phone') });
    await sender.step(0, 168, { grant: db.grant('a_web') });
    const staleReader = reader.disk();
    const staleSender = sender.disk();
    assert.equal(staleReader.guard.indicators, true);
    // The account hides indicators while this profile is offline with the old preference.
    db.at(0.5);
    db.sql('SELECT set_receipts(false)', 'b_phone');
    await reader.step(1, 169, { offline: true, read: true });
    assert.equal(reader.disk().guard.indicators, true);
    db.at(2);
    const event = await reader.step(2, 169, { report: 1 });
    await reader.step(2, 169, { ack: reader.send(event, 'recorded') });
    assert.equal(reader.disk().guard.indicators, false);
    assert.equal(db.state(), '169|t|f|f|t');
    assert.equal(db.status(), 'sent');

    // Cleared storage before expiry: a fresh fetch carries the read and starts nothing new.
    db.at(3);
    await reader.step(3, 169, {
      restart: true,
      wipe: true,
      read: true,
      grant: db.grant('b_phone'),
    });
    // A profile restored from before the read takes the shared read before rendering.
    db.at(4);
    await reader.step(4, 169, { restart: true, restore: staleReader, read: true });
    assert.equal(reader.disk().copy.read, hour);
    // Offline first, the restored profile cannot know: it shows its old unread copy.
    await reader.step(5, 168, { restart: true, restore: staleReader, offline: true });
    await sender.step(5, 168, { restart: true, restore: staleSender, offline: true });
    assert.equal(db.status(), 'sent');

    db.at(200);
    db.sql('SELECT * FROM purge()');
    await reader.step(200, null, {
      restart: true,
      wipe: true,
      read: true,
      grant: db.grant('b_phone'),
    });
    await reader.step(200, null, { restart: true, restore: staleReader, read: true });
    await sender.step(200, null, { restart: true, restore: staleSender });
    assert.equal(db.state(), '169|t|t||f');
    assert.equal(db.status(), '');
  });

  test(engine + ' removes a missed read at the unread limit while disconnected', async (t) => {
    const db = service(t);
    const reader = await installation(t, engine, db, 'b_phone');
    const offline = await installation(t, engine, db, 'a_web');
    const online = await installation(t, engine, db, 'a_phone');
    await reader.step(0, 168, { grant: db.grant('b_phone') });
    await offline.step(0, 168, { grant: db.grant('a_web') });
    await online.step(0, 168, { grant: db.grant('a_phone') });
    db.at(1);
    const event = await reader.step(1, 169, { read: true, report: 1, indicator: true });
    reader.send(event, 'recorded');
    await offline.step(25, 168, { offline: true });
    db.at(30);
    await online.step(30, 169);
    // A week from any read never ends before the unread limit, so missing the read
    // can only make the disconnected copy end earlier than the shared deadline.
    await offline.step(168 - 1 / hour, 168, { offline: true, restart: true });
    await offline.step(168, null, { offline: true });
    await online.step(169 - 1 / hour, 169, { offline: true });
    await online.step(169, null, { offline: true });
  });
}
