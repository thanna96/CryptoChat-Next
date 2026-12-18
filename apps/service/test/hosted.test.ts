import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultRateLimits } from '../src/context.ts';
import { startService } from '../src/service.ts';
import { appPolicy } from '../src/http.ts';
import { hosted, origin, publicHost } from './hosted.ts';
import { makeCertificates } from './tls.ts';

test('hosted mode reaches PostgreSQL over verified TLS and ignores sslmode in the URL', async (t) => {
  const h = await hosted(t);
  const { rows } = await h.service.context.db.query<{ ssl: boolean }>(
    'select ssl from pg_stat_ssl where pid = pg_backend_pid()',
  );
  assert.equal(rows[0]?.ssl, true);
  const applied = await h.service.context.db.query<{ name: string }>(
    'select name from schema_migrations order by name',
  );
  assert.ok(
    applied.rows.some((row) => row.name === '012_rate_windows.sql'),
    'migrations ran',
  );

  // A certificate from another authority is refused, so the service does not start.
  const other = makeCertificates(h.root, 'other');
  await assert.rejects(
    startService({
      deployment: 'hosted',
      publicOrigin: origin,
      proxyHops: 1,
      databaseTarget: { url: h.databaseUrl, ca: other.ca },
      smtp: { host: '127.0.0.1', port: h.smtp.port, tls: 'implicit', from: 'x@example.invalid' },
      port: 0,
      sweepMs: 0,
      log: () => undefined,
    }),
    /certificate/i,
  );
});

test('only the public host is served, over HTTPS, with HSTS and the same page policy', async (t) => {
  const h = await hosted(t);
  const health = await h.call('GET', '/api/health');
  assert.equal(health.status, 200);
  assert.deepEqual(health.body, { ok: true, apiVersion: 1 });
  assert.equal(health.headers.get('strict-transport-security'), 'max-age=31536000');

  // The platform health check may use any name and plain HTTP. It learns nothing more.
  const probe = await h.call('GET', '/api/health', {
    headers: { host: '10.0.0.5:8080', 'x-forwarded-proto': 'http' },
  });
  assert.equal(probe.status, 200);
  assert.deepEqual(Object.keys(probe.body).sort(), ['apiVersion', 'ok']);

  for (const host of [
    '127.0.0.1',
    `127.0.0.1:${h.service.port}`,
    'localhost',
    'evil.example.invalid',
    '',
  ]) {
    const response = await h.call('GET', '/api/me', { headers: { host } });
    assert.equal(response.status, 421, host);
  }
  assert.equal(
    (await h.call('GET', '/api/me', { headers: { host: 'CHAT.example.invalid' } })).status,
    401,
  );

  const plain = await h.call('GET', '/some/path?x=1', { headers: { 'x-forwarded-proto': 'http' } });
  assert.equal(plain.status, 308);
  assert.equal(plain.headers.get('location'), `https://${publicHost}/some/path?x=1`);

  const page = await h.call('GET', '/');
  assert.equal(page.status, 503, 'no export in the test web root');
  const app = await h.call('GET', '/index.html');
  assert.equal(
    app.headers.get('content-security-policy'),
    page.headers.get('content-security-policy'),
  );
  assert.equal(page.headers.get('strict-transport-security'), 'max-age=31536000');
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
  assert.ok(appPolicy.includes("script-src 'self' 'wasm-unsafe-eval'"));
});

test('the development surfaces do not exist in hosted mode', async (t) => {
  const h = await hosted(t, { allowlist: ['ada_hosted@example.invalid'] });
  const missing = await h.call('GET', '/dev/nothing');
  assert.equal(missing.status, 404);
  for (const [method, path] of [
    ['GET', '/dev/mail'],
    ['GET', '/dev/mail.json'],
    ['GET', '/dev/clock'],
    ['POST', '/dev/clock'],
    ['HEAD', '/dev/mail'],
    ['GET', '/dev'],
  ] as const) {
    const response = await h.call(method, path, {
      body: method === 'POST' ? { advance: 86_400 } : undefined,
    });
    assert.equal(response.status, 404, method + ' ' + path);
    if (method !== 'HEAD') assert.deepEqual(response.body, missing.body, path);
  }
  assert.equal((await h.call('HEAD', '/devices')).status, 503, 'only /dev itself is missing');
  assert.equal(h.service.context.mail, null, 'no mail sink in memory');
  const before = h.service.context.clock.offset;
  await h.call('POST', '/dev/clock', { body: { advance: 3600 } });
  assert.equal(h.service.context.clock.offset, before, 'the clock did not move');

  // The rate limits are the defaults, in the database.
  assert.deepEqual(h.service.context.limiter.rules, defaultRateLimits);
  assert.ok(h.service.context.limiter.store);

  // No origin gets cross-origin access, the Expo development origins included.
  for (const devOrigin of ['http://localhost:8081', 'http://127.0.0.1:8081', origin]) {
    const preflight = await h.call('OPTIONS', '/api/auth/code', {
      headers: {
        origin: devOrigin,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type',
      },
    });
    assert.equal(preflight.headers.get('access-control-allow-origin'), null, devOrigin);
    const simple = await h.call('GET', '/api/health', { headers: { origin: devOrigin } });
    assert.equal(simple.headers.get('access-control-allow-origin'), null, devOrigin);
  }
});

test('limits hold across a restart and count each forwarded client separately', async (t) => {
  const h = await hosted(t, { allowlist: ['ada_limits@example.invalid'] });
  const ada = await h.signIn('ada_limits@example.invalid', 'ada_limits');
  const lookups = defaultRateLimits.lookup.count;
  // Account creation counted one lookup for the username.
  for (let i = 1; i < lookups; i += 1) {
    assert.equal(
      (await h.call('GET', '/api/users/nobody_' + i, { session: ada.session })).status,
      404,
    );
  }
  assert.equal((await h.call('GET', '/api/users/nobody_x', { session: ada.session })).status, 429);
  await h.restart();
  const after = await h.call('GET', '/api/users/nobody_y', { session: ada.session });
  assert.equal(after.status, 429, 'a restart does not reset the account limit');
  assert.ok(after.body.error.retryAfter > 0);

  // codeClient counts by the address the proxy reported, not the proxy's own address.
  const client = (n: number) => ({ 'x-forwarded-for': `192.0.2.1, 203.0.113.${n}` });
  const per = defaultRateLimits.codeClient.count;
  for (let i = 0; i < per; i += 1) {
    const response = await h.call('POST', '/api/auth/code', {
      body: { email: `visitor_${i}@example.invalid` },
      headers: client(10),
    });
    assert.equal(response.status, 202);
  }
  const refused = await h.call('POST', '/api/auth/code', {
    body: { email: 'visitor_x@example.invalid' },
    headers: { 'x-forwarded-for': '203.0.113.10' },
  });
  assert.equal(refused.status, 429, 'the leftmost entry a client writes does not count');
  await h.restart();
  assert.equal(
    (
      await h.call('POST', '/api/auth/code', {
        body: { email: 'visitor_y@example.invalid' },
        headers: client(10),
      })
    ).status,
    429,
    'the client limit holds across a restart',
  );
  assert.equal(
    (
      await h.call('POST', '/api/auth/code', {
        body: { email: 'visitor_z@example.invalid' },
        headers: client(11),
      })
    ).status,
    202,
  );

  // The table keeps keyed hashes only, and the sweep removes ended windows.
  const { rows } = await h.service.context.db.query<{ key: string }>(
    'select key from rate_windows',
  );
  assert.ok(rows.length > 0);
  for (const { key } of rows) {
    assert.doesNotMatch(key, /203\.0\.113|ada|lookup|codeClient|[0-9a-f]{8}-/);
  }
  h.clock.offset += 86_400 + 1;
  await h.service.context.limiter.purge();
  assert.equal((await h.service.context.db.query('select 1 from rate_windows')).rowCount, 0);
});

test('the daily code cap holds across a restart', async (t) => {
  const h = await hosted(t, { allowlist: ['cap@example.invalid'] });
  const email = 'cap@example.invalid';
  const day = defaultRateLimits.codeDay.count;
  let sent = 0;
  // Five codes per ten minutes: step the clock to spread the day's twenty.
  while (sent < day) {
    const response = await h.call('POST', '/api/auth/code', {
      body: { email },
      headers: { 'x-forwarded-for': `203.0.113.${50 + (sent % 100)}` },
    });
    assert.equal(response.status, 202);
    sent += 1;
    if (sent % 5 === 0) h.clock.offset += 601;
    if (sent === 10) await h.restart();
  }
  await h.restart();
  const over = await h.call('POST', '/api/auth/code', { body: { email } });
  assert.equal(over.status, 429);
});
