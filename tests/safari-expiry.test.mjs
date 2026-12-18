import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyReturn } from '../proofs/client-expiry/safari-observations.mjs';

const previous = { id: 'original', accepted: 0, body: 'Synthetic', preview: 'Sample' };
const blank = { instance: 'document', sequence: 3, body: '', preview: '', copy: previous };
const expired = {
  ...blank,
  navigated: false,
  firstBlank: true,
  activation: { signal: 'visibilitychange', trusted: true },
  transitions: [
    ['hidden', true, true],
    ['visible', true, true],
  ],
  showedText: false,
  retired: { original: { until: 1209600 } },
  copy: null,
};
const verify = (changes = {}, sample = blank) =>
  verifyReturn({
    instance: blank.instance,
    sequence: 3,
    frame: { ...expired, ...changes },
    blank: sample,
    previous,
    copy: null,
  });

test('Safari evidence needs one preserved document and trusted visibility changes', () => {
  verify();
  assert.throws(() => verify({ instance: 'replacement' }));
  assert.throws(() => verify({ navigated: true }));
  assert.throws(() => verify({ sequence: 2 }));
  assert.throws(() => verify({ activation: { signal: 'focus', trusted: false } }));
  assert.throws(() => verify({ activation: { signal: 'pageshow', trusted: true } }));
  assert.throws(() =>
    verify({
      transitions: [
        ['hidden', false, true],
        ['visible', true, true],
      ],
    }),
  );
});

test('an empty final DOM cannot conceal an earlier render or a retained payload', () => {
  assert.throws(() => verify({}, { ...blank, preview: 'Synthetic' }));
  assert.throws(() => verify({ firstBlank: false }));
  assert.throws(() => verify({ showedText: true }));
  assert.throws(() => verify({ body: 'Synthetic' }));
  assert.throws(() => verify({ preview: 'Synthetic' }));
  assert.throws(() => verify({ copy: { id: 'old' } }));
  assert.throws(() => verify({ deadline: 604800 }));
});

test('a missing stored copy before the clock arrives cannot count as expiry', () => {
  verify();
  assert.throws(() => verify({}, { ...blank, copy: null }));
  assert.throws(() => verify({}, { ...blank, copy: { ...previous, id: 'another' } }));
  assert.throws(() => verify({ retired: {} }));
  assert.throws(() => verify({ retired: { original: { until: 0 } } }));
});
