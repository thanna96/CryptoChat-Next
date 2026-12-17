import assert from 'node:assert/strict';
import { test } from 'node:test';
import { queryObjects } from 'node:v8';
import { harness } from './harness.ts';

test('finished requests leave nothing behind on the shutdown signal', async (t) => {
  const h = await harness(t);
  const alice = await h.person('alice_memory');
  const before = queryObjects(AbortController, { format: 'count' });
  for (let i = 0; i < 200; i += 1) {
    assert.equal((await h.call('GET', '/me', { session: alice.session })).status, 200);
  }
  // queryObjects collects garbage first, so only controllers still referenced are counted.
  const after = queryObjects(AbortController, { format: 'count' });
  assert.ok(after - before < 50, `${after - before} request controllers are still held`);
});
