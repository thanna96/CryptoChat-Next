import assert from 'node:assert/strict';
import { test } from 'node:test';
import { harness } from './harness.ts';

const devOrigin = 'http://localhost:8081';

test('the development origins can reach the API but not the mail page or the clock', async (t) => {
  const h = await harness(t);
  await h.signIn('dev_origin@example.invalid', 'dev_origin');

  const api = await fetch(h.base + '/api/health', { headers: { origin: devOrigin } });
  assert.equal(api.headers.get('access-control-allow-origin'), devOrigin);

  for (const path of ['/dev/mail.json', '/dev/mail']) {
    const page = await fetch(h.base + path, { headers: { origin: devOrigin } });
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('access-control-allow-origin'), null, path);
    await page.arrayBuffer();
  }

  const preflight = await fetch(h.base + '/dev/clock', {
    method: 'OPTIONS',
    headers: {
      origin: devOrigin,
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'content-type',
    },
  });
  assert.equal(preflight.headers.get('access-control-allow-origin'), null);
  assert.equal(preflight.headers.get('access-control-allow-headers'), null);
});
