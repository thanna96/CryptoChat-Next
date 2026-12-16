import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { browser } from './browser.mjs';
import { simulator } from './simulator.mjs';

const hour = 3600;
const day = 24 * hour;
const week = 7 * day;
const finalHour = week - hour;
// A first read keeps every copy for a week from that read.
const life = week;
const unread = 'unread';
const gone = 'gone';

async function exercise(client) {
  let seq = 0;
  let epoch = 1;
  let base = 0;
  let disk = {};

  // Independent threads at nonzero acceptance times. All test timestamps
  // below are seconds relative to service acceptance, including expected reads.
  function thread(id, sharedAcceptance) {
    if (sharedAcceptance == null) base += 15 * day;
    const accepted = sharedAcceptance ?? base;
    const message = { epoch, id, accepted, body: 'Synthetic text ' + id, preview: 'Preview ' + id };
    return async (time, expected, options = {}) => {
      const {
        view = 'sender',
        mode,
        offline,
        indicators = true,
        other,
        grant,
        importedRead,
      } = options;
      const now = accepted + time;
      const input = { seq: ++seq, epoch, now, view, obscured: options.obscured ?? false };
      if (grant) {
        input.grant = { ...message };
        if (importedRead != null) input.grant.read = accepted + importedRead;
      }
      if (!offline) {
        input.sync = { indicators, assumeDelivered: true };
        if (other) input.sync.read = { source: 'companion', id, ...other, at: accepted + other.at };
        if (options.received) input.sync.read = { source: 'companion', ...options.received };
      }

      const result = await client.run(input, mode, async () => {
        // No application code runs between cold reopen and this inspection.
        assert.deepEqual(await client.inspect(), disk);
        await options.whileAway?.();
      });
      disk = await client.inspect();
      const label = id + ' at ' + time;
      const events = {};
      if (options.indicator) events.indicator = now;
      const reports = [];
      if (options.expiry != null) reports.push({ id, at: accepted + options.expiry });
      if (options.retiredRead) reports.push(options.retiredRead);
      if (reports.length) events.expiry = reports;
      assert.deepEqual(result.events, events, label);
      assert.equal(
        result.body,
        expected === gone || view === 'list' || input.obscured ? '' : message.body,
        label,
      );
      assert.equal(result.preview, expected === gone ? '' : message.preview, label);
      assert.equal(disk.guard.epoch, epoch, label);
      if (expected === gone) {
        assert.deepEqual(Object.keys(disk), ['guard'], label);
        assert.equal(result.deadline, undefined, label);
        assert.doesNotMatch(JSON.stringify(disk), /Synthetic text|Preview /);
      } else {
        const copy = { ...message };
        if (expected !== unread) copy.read = accepted + expected;
        if (options.pending) copy.pending = true;
        assert.deepEqual(disk.copy, copy, label);
        assert.equal(
          result.deadline,
          accepted + (expected === unread ? week : expected + life),
          label,
        );
      }
      return result.events.expiry?.[0];
    };
  }

  // Restore an exact snapshot and inspect it before application code runs.
  const reopen = (records) => ({
    mode: 'restart',
    whileAway: async () => {
      await client.restore(records);
      assert.deepEqual(await client.inspect(), records);
    },
  });

  const idle = thread('idle');
  await idle(1, unread, { grant: true, mode: 'restart', view: 'list' });
  await idle(week - 1, unread, { mode: 'restart' });
  await idle(week, gone, { view: 'recipient' });
  await idle(week + 1, gone, { mode: 'restart', other: { at: finalHour } });
  await idle(week + 2, gone, { grant: true, importedRead: finalHour });
  console.log('Passed idle unread boundary, cold opens and late replay');

  const read = thread('visible');
  await read(1, unread, { grant: true, view: 'recipient', obscured: true, other: { at: 2 } });
  assert.deepEqual(disk.guard.retired, {});
  await read(2, unread, { view: 'list' });
  await read(3, unread);
  await read(4, 4, { view: 'recipient', indicator: true, expiry: 4 });
  await read(5, 4, { other: { at: 4 }, view: 'recipient' });
  await read(6, 4, { grant: true, other: { at: 5 } });
  await read(7, 4, { other: { at: 1, source: 'unknown' } });
  await read(8, 4, { other: { at: 1, id: 'wrong' } });
  await read(9, 4, { other: { at: -1 } });
  await read(life + 3, 4, { mode: 'restart' });
  await read(life + 4, gone);
  await read(life + 5, gone);
  console.log('Passed first visible read, simultaneous and invalid fixtures, idle read boundary');

  const active = thread('active');
  await active(10, unread, { grant: true, view: 'list', indicators: false });
  await active(20, 20, { mode: 'wake', view: 'recipient', indicators: false, expiry: 20 });
  await active(21, 20, { view: 'recipient', indicators: true });
  const beforeExpiry = disk;
  await active(life + 20, gone);
  await active(life + 21, gone, reopen(beforeExpiry));
  console.log('Passed first active display on resume with indicators disabled');

  const link = thread('link');
  await link(life - 1, 0, { grant: true, importedRead: 0 });
  await link(life, gone, { mode: 'wake', view: 'recipient' });
  await link(life + 1, gone, { mode: 'restart' });
  await thread('late-link')(week, gone, { grant: true });
  console.log('Passed near-deadline import, expiry on return and expired import');

  // A read can no longer end a copy before the unread limit. A companion's
  // earlier read still shortens a copy that this installation read later.
  const shorter = thread('shorter');
  await shorter(life + 24, 30, { grant: true, importedRead: 30 });
  const snapshot = disk;
  await shorter(life + 25, gone, { mode: 'wake', other: { at: 25 }, view: 'recipient' });
  assert.deepEqual(disk.guard.retired.shorter, { until: snapshot.copy.accepted + 2 * week });
  await shorter(life, gone, reopen({ guard: disk.guard, copy: snapshot.copy }));
  assert.equal(disk.guard.now, snapshot.copy.accepted + life + 25);
  epoch++; // A separately supplied installation generation survives a full rollback.
  await shorter(life + 26, gone, {
    mode: 'restart',
    grant: true,
    whileAway: async () => {
      await client.clear();
      assert.deepEqual(await client.inspect(), {});
    },
  });
  await shorter(life + 27, gone, reopen(snapshot));
  console.log(
    'Passed shorter deadline on resume, stale payload, clock rollback, loss and stale installation',
  );

  const pause = thread('pause');
  await pause(life + 1, 10, { grant: true, importedRead: 10 });
  await pause(life + 5, gone, { mode: 'pause', other: { at: 5 }, view: 'recipient' });
  console.log('Passed forced pause with a shorter deadline');

  if (name !== 'simulator') {
    const tab = thread('tab');
    await tab(1, unread, { grant: true });
    await tab(2, 2, { mode: 'visible', view: 'recipient', indicators: false, expiry: 2 });
    await tab(3, 2, { mode: 'visibleThenFocus', view: 'recipient' });
    await tab(4, 2, { mode: 'focus', view: 'recipient' });
    await tab(life + 2, gone, { mode: 'visible', view: 'recipient' });
    const tabShorter = thread('tab-shorter');
    await tabShorter(life + 1, 10, { grant: true, importedRead: 10 });
    await tabShorter(life + 5, gone, {
      mode: 'visibleThenFocus',
      other: { at: 5 },
      view: 'recipient',
    });
    console.log('Passed synthetic visibility and focus returns without pageshow');
  }

  // Keep separate snapshots for the service, an offline reader and a
  // companion whose own later read would keep its copy until hour 172.
  const early = thread('early');
  await early(0, unread, { grant: true, view: 'list' });
  const unreadService = disk;
  const { accepted } = disk.copy;
  const until = accepted + 2 * week;
  const expire = hour + life;
  await early(hour, hour, { offline: true, view: 'recipient', pending: true });
  const firstReader = disk;
  await early(4 * hour, 4 * hour, {
    ...reopen(unreadService),
    view: 'recipient',
    offline: true,
    pending: true,
  });
  const companion = disk;
  await early(expire - 1, hour, { ...reopen(firstReader), offline: true, pending: true });
  await early(expire, gone, { offline: true, view: 'recipient' });
  const retired = disk;
  assert.deepEqual(retired.guard, {
    epoch,
    now: accepted + expire,
    indicators: true,
    retired: { early: { until, pendingAt: accepted + hour } },
  });
  await early(expire + 1, gone, { mode: 'restart', offline: true, grant: true });
  assert.deepEqual(disk.guard.retired, retired.guard.retired);
  const relay = await early(expire + hour, gone, {
    indicators: false,
    view: 'recipient',
    expiry: hour,
  });
  assert.deepEqual(disk.guard.retired, { early: { until } });
  await early(expire + hour + 1, gone, { mode: 'restart', grant: true, view: 'recipient' });
  // The relayed read reaches the unread service copy before its unread limit
  // and keeps it past hour 168 until hour 169.
  await early(week - 1, unread, reopen(unreadService));
  await early(week - 1, hour, { received: relay });
  await early(week, hour);
  await early(expire, gone);
  await early(expire + 1, gone, { grant: true, importedRead: 4 * hour });
  await early(expire + hour, 4 * hour, { ...reopen(companion), offline: true, pending: true });
  await early(expire + hour, gone, { received: relay, view: 'recipient' });
  await early(expire + hour + 1, gone, { grant: true, view: 'recipient' });
  console.log('Passed offline deletion at hour 169, cold restart and hour-1 relay to both stores');

  // A new delivery on reconnect must not consume an earlier thread's pending report.
  const next = thread('next', accepted + life);
  const retiredRead = { id: 'early', at: accepted + hour };
  for (const previous of [retired, firstReader]) {
    for (const view of ['sender', 'recipient']) {
      const readNow = view === 'recipient';
      const status = readNow ? 2 * hour : unread;
      await next(2 * hour, status, {
        ...reopen(previous),
        grant: true,
        view,
        indicators: false,
        retiredRead,
        expiry: readNow ? 2 * hour : undefined,
      });
      assert.deepEqual(disk.guard.retired, { early: { until } });
      await next(2 * hour + 1, status, { view });
    }
  }
  console.log('Passed a new grant before and after retiring the old copy on cold reconnect');

  // The first check after a long absence can also be the reconnect itself.
  await early(expire + hour, gone, { ...reopen(firstReader), expiry: hour, view: 'recipient' });
  await early(2 * week - 1, gone, { ...reopen(retired), offline: true });
  assert.deepEqual(disk.guard.retired, retired.guard.retired);
  await early(2 * week, gone);
  assert.deepEqual(disk.guard.retired, {});
  await early(2 * week + 1, gone, { ...reopen(retired), grant: true });
  assert.deepEqual(disk.guard.retired, {});
  epoch++;
  await early(expire + hour, gone, { ...reopen(retired), grant: true, view: 'recipient' });
  assert.deepEqual(disk.guard.retired, {});
  console.log('Passed reconnect at retirement, fourteen-day cutoff and installation replacement');

  // Two snapshots in the local adapter stand in for the service and reader.
  const last = thread('last-hour');
  await last(finalHour - 1, unread, { grant: true });
  const service = disk;
  await last(finalHour, finalHour, { offline: true, view: 'recipient', pending: true });
  const offlineReader = disk;
  await last(week, gone, reopen(service));
  const purged = disk;
  await last(week, finalHour, { ...reopen(offlineReader), offline: true, pending: true });
  assert.equal(disk.guard.indicators, true);
  const delayed = await last(week + 1, finalHour, { indicators: false, expiry: finalHour });
  assert.equal(disk.guard.indicators, false);
  const reader = disk;
  await last(week + 2, gone, { ...reopen(purged), received: delayed });
  await last(finalHour + life - 1, finalHour, { ...reopen(reader), indicators: true });
  await last(finalHour + life, gone);
  await last(finalHour + life + 1, gone);
  console.log(
    'Passed hour 167 → 335, service purge and stale preference without a public indicator',
  );

  const informed = thread('informed');
  await informed(finalHour, unread, { grant: true });
  await informed(week - 1, finalHour, { other: { at: finalHour } });
  await informed(week, finalHour);
  await informed(finalHour + life - 1, finalHour);
  await informed(finalHour + life, gone);
  console.log('Passed last-hour read received before the unread cutoff');

  const linked = thread('linked');
  const earlier = finalHour - hour;
  await linked(earlier, earlier, { grant: true, view: 'recipient', offline: true, pending: true });
  const expiry = await linked(earlier + 1, earlier, { indicators: false, expiry: earlier });
  // Reuse the platform with an empty store to model a second installation.
  await linked(finalHour, finalHour, {
    mode: 'restart',
    whileAway: client.clear,
    grant: true,
    view: 'recipient',
    offline: true,
    pending: true,
  });
  await linked(week + 1, earlier, { received: expiry });
  await linked(earlier + life - 1, earlier, { mode: 'restart', other: { at: finalHour } });
  await linked(earlier + life, gone);
  await linked(earlier + life + 1, gone, { mode: 'restart' });
  console.log('Passed delayed earlier read, no re-extension and deletion on disk');
}

const name = process.argv[2];
if (!['chromium', 'webkit', 'simulator'].includes(name)) {
  throw Error('Choose chromium, webkit or simulator.');
}
const folder = await mkdtemp(join(tmpdir(), 'synthetic-expiry-'));
let client;
try {
  client = name === 'simulator' ? await simulator(folder) : await browser(name, folder);
  await exercise(client);
} finally {
  try {
    await client?.close();
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
