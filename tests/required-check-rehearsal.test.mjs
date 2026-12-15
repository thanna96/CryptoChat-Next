import assert from 'node:assert/strict';
import test from 'node:test';

test('controlled gate rehearsal for issue 4', () => {
  assert.fail('Intentional source check error. The required gate must reject this revision.');
});
