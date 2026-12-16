import assert from 'node:assert/strict';
import test from 'node:test';
import '../proofs/client-expiry/policy.js';

const hour = 3600;
const epoch = 4;
const sample = (id) => ({ epoch, id, accepted: 0, body: 'Sample text', preview: 'Sample' });

// Run the same two passes used by the browser and Swift fixtures. The PostgreSQL
// integration check exercises the real store separately from these CI checks.
function installation() {
  let records = {};
  return (time, options = {}) => {
    const input = { epoch, now: time * hour, view: 'recipient', ...options };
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
  const b = { id: 'current', at: 26 * hour };
  const first = step(26, { grant: sample('current'), sync });
  assert.deepEqual(first.events, { expiry: [b, a] });
  assert.deepEqual(step(27, { sync }).events, first.events);
  sync.ack = { ...a, epoch, result: 'recorded' };
  const partial = step(28, { sync });
  assert.deepEqual(partial.events, { expiry: [b] });
  assert.deepEqual(partial.records.guard.retired.old, { until: 192 * hour });
  sync.ack = { ...b, epoch, result: 'kept' };
  assert.deepEqual(step(29, { sync }).events, {});
  assert.deepEqual(step(30, { sync }).events, {});
});

test('unrelated or nonterminal replies cannot erase a retired report before cutoff', () => {
  const step = installation();
  step(1, { grant: sample('first') });
  const event = { id: 'first', at: hour };
  const ack = { ...event, epoch, result: 'recorded' };
  for (const change of [{ id: 'second' }, { at: 3 }, { epoch: 3 }, { result: 'denied' }]) {
    const result = step(26, { sync: { indicators: true, ack: { ...ack, ...change } } });
    assert.equal(result.records.copy, undefined);
    assert.deepEqual(result.events, { expiry: [event] });
  }
  const last = step(192, { sync: { indicators: true } });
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
  assert.equal(late.deadline, 191 * hour);
  assert.deepEqual(late.events, { expiry: [{ id: grant.id, at: 167 * hour }] });
  sync.read = { id: grant.id, source: 'companion', at: 166 * hour, cleared: true };
  const earlier = step(169, { sync });
  assert.equal(earlier.deadline, 190 * hour);
  assert.deepEqual(earlier.events, {});
  assert.equal(step(190).records.copy, undefined);
});
