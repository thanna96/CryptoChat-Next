// A web text field after a render: keep, write the app's text, or wait for typing the app has
// not heard about yet. Synthetic text only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { settle } from '../apps/client/src/platform/field.ts';

test('a field that already shows the wanted text is left alone', () => {
  assert.equal(settle('', '', ''), 'keep');
  assert.equal(settle('Synthetic note', 'Synthetic note', ''), 'keep');
});

test('typing the app has not heard about is never overwritten by older text', () => {
  // Typed into an empty field, and a render still carries the empty text.
  assert.equal(settle('test_ben', '', ''), 'wait');
  // One more letter typed, and a render still carries the text before it.
  assert.equal(settle('Synthetic note!', 'Synthetic note', 'Synthetic note'), 'wait');
});

test('the app writes when the field still shows what it last knew', () => {
  // A stored draft shown in a new field.
  assert.equal(settle('', 'Synthetic draft', ''), 'write');
  // Cleared after sending.
  assert.equal(settle('Synthetic note', '', 'Synthetic note'), 'write');
  // The app kept a shorter text than the one it was told about.
  assert.equal(settle('Synthetic note!', 'Synthetic note', 'Synthetic note!'), 'write');
});
