import assert from 'node:assert/strict';
import test from 'node:test';
import '../proofs/client-expiry/policy.js';
import '../proofs/client-expiry/retry.js';

const hour = 3600;
const epoch = 4;
const sample = (id) => ({ epoch, id, accepted: 0, body: 'Sample text', preview: 'Sample' });

// Run the same two passes used by the browser and Swift fixtures. The PostgreSQL
// integration check exercises the real store separately from these CI checks.
function installation() {
  let records = {};
  return (time, options = {}) => {
    const input = { epoch, now: Math.round(time * hour), view: 'recipient', ...options };
    const first = globalThis.advance(records, input, 'prepare');
    assert.deepEqual(first.events, {});
    const result = globalThis.advance(
      first.records,
      input,
      first.records.copy ? 'visible' : 'hidden',
    );
    records = structuredClone(result.records);
    return result;
  };
}

test('lost replies preserve both retired and live read times until separately confirmed', () => {
  const step = installation();
  step(1, { grant: sample('old') });
  const sync = { indicators: false };
  const a = { id: 'old', at: hour };
  const b = { id: 'current', at: 170 * hour };
  const first = step(170, { grant: { ...sample('current'), accepted: 169 * hour }, sync });
  assert.deepEqual(first.events, { expiry: [b, a] });
  assert.deepEqual(step(171, { sync }).events, first.events);
  sync.ack = { ...a, epoch, result: 'recorded' };
  const partial = step(172, { sync });
  assert.deepEqual(partial.events, { expiry: [b] });
  assert.deepEqual(partial.records.guard.retired.old, { until: 336 * hour });
  sync.ack = { ...b, epoch, result: 'kept' };
  assert.deepEqual(step(173, { sync }).events, {});
  assert.deepEqual(step(174, { sync }).events, {});
});

test('unrelated or nonterminal replies cannot erase a retired report before cutoff', () => {
  const step = installation();
  step(1, { grant: sample('first') });
  const event = { id: 'first', at: hour };
  const ack = { ...event, epoch, result: 'recorded' };
  for (const change of [{ id: 'second' }, { at: 3 }, { epoch: 3 }, { result: 'denied' }]) {
    const result = step(170, { sync: { indicators: true, ack: { ...ack, ...change } } });
    assert.equal(result.records.copy, undefined);
    assert.deepEqual(result.events, { expiry: [event] });
  }
  const last = step(336, { sync: { indicators: true } });
  assert.deepEqual(last.events, {});
  assert.deepEqual(last.records.guard.retired, {});
});

test('a slow clock cannot extend an unread copy after learning the service cutoff', () => {
  const step = installation();
  const grant = sample('late');
  step(1, { grant, view: 'sender' });
  const sync = {
    indicators: true,
    asOf: 168 * hour,
    read: { id: grant.id, source: 'companion', at: 167 * hour, cleared: true },
  };
  const result = step(167.975, { sync, view: 'sender' });
  assert.equal(result.records.copy, undefined);
  assert.equal(result.records.guard.now, 168 * hour);
  assert.equal(step(167, { grant }).records.copy, undefined);
});

test('service time still honors the offline reader’s own window and a shorter shared one', () => {
  const step = installation();
  const grant = sample('last');
  step(167, { grant });
  const sync = { indicators: true, asOf: 168 * hour };
  const late = step(167, { sync });
  assert.equal(late.deadline, 335 * hour);
  assert.deepEqual(late.events, { expiry: [{ id: grant.id, at: 167 * hour }] });
  sync.read = { id: grant.id, source: 'companion', at: 166 * hour, cleared: true };
  const earlier = step(169, { sync });
  assert.equal(earlier.deadline, 334 * hour);
  assert.deepEqual(earlier.events, {});
  assert.equal(step(333).records?.copy?.id, grant.id);
  assert.equal(step(334).records.copy, undefined);
});

const minute = 60;
const at = (seconds) => seconds / hour;

test('a clock set back offline hides the copy until service time and never lengthens it', () => {
  const grant = sample('rolled');
  const online = (asOf) => ({ indicators: false, asOf, assumeDelivered: true });
  for (const reconnect of [10, 200]) {
    const step = installation();
    const read = step(0, { grant, sync: online(0) });
    assert.equal(read.deadline, 168 * hour);
    assert.equal(step(1).deadline, 168 * hour);
    // Within the tolerated five minutes the copy stays and keeps its deadline.
    assert.equal(step(at(hour - 4 * minute)).deadline, 168 * hour);
    assert.equal(step(at(hour - 5 * minute)).deadline, 168 * hour);
    // Beyond it the clock cannot measure elapsed time. Nothing renders and no read starts.
    for (const time of [at(hour - 5 * minute - 1), -2, -47, -17]) {
      const held = step(time);
      assert.equal(held.records.copy, undefined, 'held at ' + time);
      assert.equal(held.held, true);
      assert.equal(held.records.guard.parked.read, 0);
      assert.equal(held.records.guard.now, hour);
      assert.deepEqual(held.events, {});
    }
    // Service time releases the hold. The deadline is the original one, never later.
    const back = step(-17, { sync: online(reconnect * hour) });
    assert.equal(back.held, undefined);
    assert.equal(back.records.guard.parked, undefined);
    if (reconnect < 168) {
      assert.equal(back.deadline, 168 * hour);
      assert.equal(back.records.copy.body, grant.body);
    } else {
      assert.equal(back.records.copy, undefined);
      assert.deepEqual(back.records.guard.retired.rolled, { until: 336 * hour });
    }
  }
});

test('a read under a rolled-back clock takes the latest trusted time', () => {
  const grant = sample('before');
  const step = installation();
  step(0, { grant, view: 'list', sync: { indicators: true, asOf: 0 } });
  step(5, { view: 'list' });
  // Offline and two days behind: held, so it cannot start the clock.
  const held = step(-43);
  assert.equal(held.held, true);
  assert.equal(held.records.guard.parked.read, undefined);
  // Connected with the clock still behind: the read uses service time, after the fetch.
  const read = step(-43, { sync: { indicators: true, asOf: 6 * hour, assumeDelivered: true } });
  assert.equal(read.records.copy.read, 6 * hour);
  assert.deepEqual(read.events, { indicator: 6 * hour, expiry: [{ id: 'before', at: 6 * hour }] });
  assert.equal(read.deadline, 174 * hour);
});

test('a device more than five minutes fast reports a read the service accepts', () => {
  for (const [ahead, reported] of [
    [5 * minute, 10 * hour + 5 * minute],
    [5 * minute + 1, 10 * hour],
    [26 * hour, 10 * hour],
  ]) {
    const step = installation();
    step(0, { grant: sample('fast'), view: 'list', sync: { indicators: false, asOf: 0 } });
    const read = step(at(10 * hour + ahead), { sync: { indicators: false, asOf: 10 * hour } });
    assert.deepEqual(read.events, { expiry: [{ id: 'fast', at: reported }] }, 'ahead ' + ahead);
    assert.equal(read.records.copy.read, reported);
  }
});

test('lost storage and a stale preference synchronize without a hidden indicator', () => {
  const grant = { ...sample('stale'), read: hour };
  const fresh = installation();
  const restored = fresh(2, { grant, sync: { indicators: false, asOf: 2 * hour } });
  assert.equal(restored.deadline, 169 * hour);
  assert.deepEqual(restored.events, {});
  // A stale profile still believes indicators are on and holds an unread copy.
  const stale = installation();
  stale(0, { grant: sample('stale'), view: 'list', sync: { indicators: true, asOf: 0 } });
  const offline = stale(3);
  assert.equal(offline.records.copy.read, 3 * hour);
  assert.deepEqual(offline.events, {});
  const reconnect = stale(4, {
    sync: {
      indicators: false,
      asOf: 4 * hour,
      read: { id: 'stale', source: 'companion', at: hour },
    },
  });
  assert.equal(reconnect.deadline, 169 * hour);
  assert.deepEqual(reconnect.events, {});
  assert.equal(
    stale(169, { sync: { indicators: false, asOf: 169 * hour } }).records.copy,
    undefined,
  );
});

test('automatic retries stop by the latest trusted time under each option', () => {
  const attempt = 1000 * hour;
  const day = 24 * hour * 1000;
  const cases = { current: day, 'client-cutoff': day - 600000, 'service-window': day };
  for (const [option, limit] of Object.entries(cases)) {
    const last = attempt + limit - 1;
    assert.equal(globalThis.retryDecision(attempt, last, last, option), 'retry');
    assert.equal(globalThis.retryDecision(attempt, last + 1, last + 1, option), 'confirm');
    // A clock set back two days after the attempt cannot reopen automatic retries.
    assert.equal(globalThis.retryDecision(attempt, attempt - 2 * day, last + 1, option), 'confirm');
  }
  assert.throws(() => globalThis.retryDecision(attempt, attempt, attempt, 'longer'));
});
