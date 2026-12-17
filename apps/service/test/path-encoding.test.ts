/* eslint-disable @typescript-eslint/no-explicit-any */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { harness } from './harness.ts';

test('a malformed escape in an API path is a client error, not a failure', async (t) => {
  const h = await harness(t);
  const alice = await h.person('alice_path');
  const logged: unknown[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void logged.push(args);
  t.after(() => {
    console.error = original;
  });
  for (const path of ['/users/%E0%A4%A', '/contacts/%zz/accept', '/messages/%/read']) {
    const response = await fetch(h.base + '/api' + path, {
      method: path.startsWith('/users') ? 'GET' : 'POST',
      headers: { authorization: 'Bearer ' + alice.session, 'content-type': 'application/json' },
      body: path.startsWith('/users') ? undefined : '{}',
    });
    assert.equal(response.status, 400, path);
    assert.equal(((await response.json()) as any).error.code, 'invalid_request');
  }
  assert.deepEqual(logged, []);
});
