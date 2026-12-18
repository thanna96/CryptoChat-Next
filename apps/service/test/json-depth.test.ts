import assert from 'node:assert/strict';
import { test } from 'node:test';
import { harness, type Person } from './harness.ts';

const nested = (levels: number) => '{"a":'.repeat(levels) + '"x"' + '}'.repeat(levels);

test('the service refuses bodies nested too deeply and keeps ordinary ones', async (t) => {
  const h = await harness(t);
  const alice = await h.person('alice_depth');
  const bob = await h.person('bob_depth');
  await h.connect(alice, bob);
  const start = (await h.call('GET', '/sync', { session: alice.session })).body.next as string;

  let txn = 0;
  const send = async (from: Person, to: Person, content: string) => {
    txn += 1;
    const body = `{"body":{"messages":{"${to.userId}":{"${to.deviceId}":${content}}}}}`;
    const response = await fetch(h.base + `/api/crypto/sendToDevice/m.test/depth-${txn}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + from.session },
      body,
    });
    return { status: response.status, body: await response.json() };
  };

  // Four wrapper levels plus the content.
  assert.equal((await send(bob, alice, nested(60))).status, 200);
  // Brackets inside strings are text, not nesting.
  assert.equal(
    (await send(bob, alice, JSON.stringify({ text: '[{'.repeat(500) + '\\"' }))).status,
    200,
  );
  for (const levels of [61, 10_000, 40_000]) {
    const refused = await send(bob, alice, nested(levels));
    assert.equal(refused.status, 400, `depth ${levels}`);
    assert.equal(refused.body.error.code, 'invalid_request');
  }

  const sync = await h.call('GET', '/sync?since=' + start, { session: alice.session });
  assert.equal(sync.status, 200);
  assert.equal(sync.body.crypto.toDevice.length, 2);
});
