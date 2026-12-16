import assert from 'node:assert/strict';
import test from 'node:test';
import { selectHistory } from '../proofs/linked/history.mjs';

const hour = 3_600_000;
const unread = { id: 'one', accepted: 0, read: null };
const late = { id: 'two', accepted: 0, read: 167 * hour };
const copies = [unread, late];

test('a final-hour read keeps its deadline without marking an unread import as read', () => {
  const exported = selectHistory(copies, copies, 168 * hour - 1);
  assert.deepEqual(exported, [unread, late]);
  for (const delta of [0, 1]) {
    assert.deepEqual(selectHistory(exported, copies, 168 * hour + delta), [late]);
    assert.deepEqual(selectHistory(exported, copies, 191 * hour + delta), []);
  }
  assert.deepEqual(selectHistory(exported, copies, 191 * hour - 1), [late]);
  assert.equal(unread.read, null);
});

test('missing or changed grants cannot restore a copy or extend its lifetime in transit', () => {
  const now = 167 * hour;
  for (const grants of [
    [],
    [{ ...late, read: 145 * hour }],
    [{ ...late, read: null }],
    [{ ...unread, accepted: 100 }],
  ]) {
    assert.deepEqual(selectHistory(copies, grants, now), []);
  }
  assert.throws(() => selectHistory(copies, [late, late], now), /Conflicting/);
  assert.throws(() => selectHistory([late, late], copies, now), /Repeated/);
});

test('invalid acceptance or first-read times cannot authorize a transfer', () => {
  for (const entry of [
    { ...late, id: '' },
    { ...late, id: undefined },
    { ...late, accepted: -1 },
    { ...unread, accepted: 169 * hour },
    { ...unread, accepted: 42, read: 41 },
    { ...unread, read: 168 * hour },
    { ...unread, read: 169 * hour },
    { ...late, read: '0' },
    { ...late, read: undefined },
  ]) {
    assert.deepEqual(selectHistory([entry], [entry], 168 * hour), []);
  }
  assert.throws(() => selectHistory(copies, copies, NaN), /Invalid clock/);
});
