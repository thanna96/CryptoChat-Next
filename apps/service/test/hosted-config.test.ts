import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from 'yaml';
import { ConfigError, developmentSettings, hostedSettings, readConfig } from '../src/config.ts';
import { checkOptions, clientAddress } from '../src/service.ts';

const hostedEnv = {
  CRYPTOCHAT_DEPLOYMENT: 'hosted',
  CRYPTOCHAT_PUBLIC_ORIGIN: 'https://chat.example.invalid',
  CRYPTOCHAT_PROXY_HOPS: '1',
  CRYPTOCHAT_DATABASE_URL: 'postgres://cryptochat@db.example.invalid:5432/cryptochat',
  CRYPTOCHAT_SMTP_HOST: 'smtp.example.invalid',
  CRYPTOCHAT_MAIL_FROM: 'CryptoChat <sign-in@example.invalid>',
};

const refuses = (env: NodeJS.ProcessEnv, pattern: RegExp) =>
  assert.throws(
    () => readConfig(env),
    (error: Error) => {
      assert.ok(error instanceof ConfigError, error.message);
      assert.match(error.message, pattern);
      return true;
    },
  );

test('the local default reads exactly as before', () => {
  const config = readConfig({ CRYPTOCHAT_DB_HOST: '/tmp/socket', CRYPTOCHAT_MAIL: 'sink' });
  assert.equal(config.deployment, 'local');
  assert.equal(config.listenHost, '127.0.0.1');
  assert.equal(config.port, 4400);
  assert.deepEqual(config.mail, { kind: 'sink' });
  assert.deepEqual(config.signIn, { open: true, allowlist: [] });
  assert.equal(config.proxyHops, 0);
  assert.deepEqual(config.database, {
    socket: '/tmp/socket',
    database: 'cryptochat',
    user: 'cryptochat',
  });
  refuses({}, /CRYPTOCHAT_DB_HOST/);
  refuses({ CRYPTOCHAT_DB_HOST: '/tmp/s', CRYPTOCHAT_LISTEN_HOST: '0.0.0.0' }, /loopback/);
  refuses({ CRYPTOCHAT_DB_HOST: '/tmp/s', CRYPTOCHAT_MAIL: 'smtp' }, /never sends mail/);
  for (const name of hostedSettings) {
    refuses({ CRYPTOCHAT_DB_HOST: '/tmp/s', [name]: '1' }, /hosted mode only/);
  }
});

test('hosted mode starts from a complete configuration with sign-in closed', () => {
  const config = readConfig(hostedEnv);
  assert.equal(config.deployment, 'hosted');
  assert.equal(config.listenHost, '0.0.0.0');
  assert.equal(config.publicOrigin, 'https://chat.example.invalid');
  assert.deepEqual(config.signIn, { open: false, allowlist: [] });
  assert.equal(config.mail.kind, 'smtp');
  if (config.mail.kind === 'smtp') {
    assert.equal(config.mail.smtp.port, 465);
    assert.equal(config.mail.smtp.tls, 'implicit');
  }
  const starttls = readConfig({ ...hostedEnv, CRYPTOCHAT_SMTP_PORT: '587' });
  assert.equal(starttls.mail.kind === 'smtp' && starttls.mail.smtp.tls, 'starttls');
  const listed = readConfig({
    ...hostedEnv,
    CRYPTOCHAT_SIGN_IN_ALLOWLIST: ' Ada@Example.invalid , bea@example.invalid',
  });
  assert.deepEqual(listed.signIn.allowlist, ['ada@example.invalid', 'bea@example.invalid']);
  assert.equal(readConfig({ ...hostedEnv, CRYPTOCHAT_REGISTRATION: 'open' }).signIn.open, true);
});

test('hosted mode takes the direct connection string that Neon names, and refuses a pooled one', () => {
  const { CRYPTOCHAT_DATABASE_URL: own, ...rest } = hostedEnv;
  const direct = 'postgresql://owner:invented@ep-synthetic-1.region.aws.example.invalid/app';
  const pooled = direct.replace('synthetic-1.', 'synthetic-1-pooler.');
  assert.deepEqual(readConfig({ ...rest, DATABASE_URL_UNPOOLED: direct }).database, {
    url: direct,
    ca: undefined,
  });
  // The service's own name wins.
  const both = readConfig({ ...hostedEnv, DATABASE_URL_UNPOOLED: direct }).database;
  assert.equal('url' in both && both.url, own);
  refuses({ ...rest, DATABASE_URL_UNPOOLED: pooled }, /^DATABASE_URL_UNPOOLED must be the direct/);
  refuses({ ...rest, CRYPTOCHAT_DATABASE_URL: pooled }, /must be the direct/);
  // Neon's pooled name alone is not enough, and the local build never reaches for either.
  refuses({ ...rest, DATABASE_URL: pooled }, /needs CRYPTOCHAT_DATABASE_URL/);
  refuses({ DATABASE_URL_UNPOOLED: direct }, /CRYPTOCHAT_DB_HOST/);
});

test('hosted mode refuses every development setting', () => {
  for (const name of developmentSettings) {
    refuses(
      { ...hostedEnv, [name]: name === 'CRYPTOCHAT_CLOCK' ? 'adjustable' : '1' },
      /development setting/,
    );
  }
  refuses({ ...hostedEnv, CRYPTOCHAT_RATE_LIMITS: 'relaxed' }, /development setting/);
  refuses({ ...hostedEnv, CRYPTOCHAT_MAIL: 'sink' }, /SMTP only/);
});

test('hosted mode refuses an incomplete or unsafe configuration', () => {
  const without = (name: keyof typeof hostedEnv) => {
    const env: NodeJS.ProcessEnv = { ...hostedEnv };
    delete env[name];
    return env;
  };
  refuses(without('CRYPTOCHAT_PUBLIC_ORIGIN'), /CRYPTOCHAT_PUBLIC_ORIGIN/);
  refuses(without('CRYPTOCHAT_PROXY_HOPS'), /CRYPTOCHAT_PROXY_HOPS/);
  refuses(without('CRYPTOCHAT_DATABASE_URL'), /CRYPTOCHAT_DATABASE_URL/);
  refuses(without('CRYPTOCHAT_SMTP_HOST'), /CRYPTOCHAT_SMTP_HOST/);
  refuses(without('CRYPTOCHAT_MAIL_FROM'), /CRYPTOCHAT_MAIL_FROM/);
  for (const value of [
    'http://chat.example.invalid',
    'https://chat.example.invalid/app',
    'https://chat.example.invalid?x=1',
    'https://127.0.0.1',
    'https://localhost',
    'chat.example.invalid',
  ]) {
    refuses({ ...hostedEnv, CRYPTOCHAT_PUBLIC_ORIGIN: value }, /CRYPTOCHAT_PUBLIC_ORIGIN/);
  }
  refuses({ ...hostedEnv, CRYPTOCHAT_PROXY_HOPS: 'many' }, /whole number/);
  refuses(
    { ...hostedEnv, CRYPTOCHAT_PROXY_HOPS: '0', CRYPTOCHAT_CLIENT_IP_HEADER: 'x-real-ip' },
    /behind a proxy/,
  );
  refuses({ ...hostedEnv, CRYPTOCHAT_SMTP_TLS: 'none' }, /implicit/);
  refuses({ ...hostedEnv, CRYPTOCHAT_SMTP_USER: 'synthetic-user' }, /both/);
  refuses({ ...hostedEnv, CRYPTOCHAT_REGISTRATION: 'invite' }, /REGISTRATION/);
  refuses(
    {
      ...hostedEnv,
      CRYPTOCHAT_REGISTRATION: 'open',
      CRYPTOCHAT_SIGN_IN_ALLOWLIST: 'a@example.invalid',
    },
    /allowlist/,
  );
  // An entry that is not an address is refused without repeating it.
  assert.throws(
    () => readConfig({ ...hostedEnv, CRYPTOCHAT_SIGN_IN_ALLOWLIST: 'not-an-address' }),
    (error: Error) => !error.message.includes('not-an-address'),
  );
  refuses({ ...hostedEnv, CRYPTOCHAT_DATABASE_URL: 'mysql://db.example.invalid/x' }, /postgres/);
  refuses({ ...hostedEnv, CRYPTOCHAT_DB_HOST: '/tmp/s' }, /not both/);
  refuses({ ...hostedEnv, CRYPTOCHAT_DEPLOYMENT: 'production' }, /local. or .hosted/);
  refuses({ ...hostedEnv, CRYPTOCHAT_DATABASE_CA: 'not a certificate' }, /PEM certificate/);
  refuses({ ...hostedEnv, CRYPTOCHAT_DATABASE_CA_FILE: '/nonexistent/ca.pem' }, /cannot be read/);
  const pemText = '-----BEGIN CERTIFICATE-----\nAA==\n-----END CERTIFICATE-----\n';
  const withCa = readConfig({ ...hostedEnv, CRYPTOCHAT_DATABASE_CA: pemText });
  assert.equal('url' in withCa.database && withCa.database.ca, pemText);
});

test('the service refuses development options in hosted mode, whatever the caller', () => {
  const base = {
    deployment: 'hosted' as const,
    publicOrigin: 'https://chat.example.invalid',
    proxyHops: 1,
    smtp: {
      host: 'smtp.example.invalid',
      port: 465,
      tls: 'implicit' as const,
      from: 'x@example.invalid',
    },
  };
  checkOptions(base);
  assert.throws(() => checkOptions({ ...base, mailSink: true }), /no mail sink/);
  assert.throws(() => checkOptions({ ...base, adjustableClock: true }), /no adjustable clock/);
  assert.throws(
    () => checkOptions({ ...base, rateLimits: { code: { count: 99, seconds: 1 } } }),
    /default rate limits/,
  );
  assert.throws(() => checkOptions({ ...base, smtp: undefined }), /SMTP/);
  assert.throws(
    () => checkOptions({ ...base, publicOrigin: 'http://chat.example.invalid' }),
    /https/,
  );
  assert.throws(() => checkOptions({ ...base, proxyHops: undefined }), /proxy/);
  assert.throws(
    () => checkOptions({ publicOrigin: 'https://chat.example.invalid' }),
    /hosted mode only/,
  );
  assert.throws(() => checkOptions({ listenHost: '0.0.0.0' }), /loopback/);
});

test('the client address comes from forwarded headers only behind a configured proxy', () => {
  const peer = '10.0.0.2';
  assert.equal(clientAddress(peer, '203.0.113.9', 0), peer, 'no proxy, no trust');
  assert.equal(clientAddress(peer, '203.0.113.9', 1), '203.0.113.9');
  // A client can write anything on the left. Only the entry the trusted proxy added counts.
  assert.equal(clientAddress(peer, '192.0.2.1, 203.0.113.9', 1), '203.0.113.9');
  assert.equal(clientAddress(peer, '192.0.2.1, 203.0.113.9, 10.0.0.1', 2), '203.0.113.9');
  assert.equal(clientAddress(peer, ['192.0.2.1', '203.0.113.9'], 1), '203.0.113.9');
  assert.equal(clientAddress(peer, '203.0.113.9', 2), peer, 'too short: did not pass every proxy');
  assert.equal(clientAddress(peer, 'not-an-address', 1), peer);
  assert.equal(clientAddress(peer, undefined, 1), peer);
  assert.equal(
    clientAddress(peer, '192.0.2.1', 1, '203.0.113.5'),
    '203.0.113.5',
    'proxy header wins',
  );
  assert.equal(clientAddress(peer, '192.0.2.1', 1, 'junk'), peer);
  // IPv6 clients count by their /64, so rotating within one subscriber's range does not help.
  assert.equal(clientAddress(peer, '2001:db8:1:2:aaaa::1', 1), '2001:db8:1:2::/64');
  assert.equal(clientAddress(peer, '2001:db8:1:2:bbbb:cccc:dddd:eeee', 1), '2001:db8:1:2::/64');
  assert.equal(clientAddress(peer, '2001:db8::1', 1), '2001:db8:0:0::/64');
  assert.equal(clientAddress('::ffff:203.0.113.9', undefined, 0), '203.0.113.9');
});

test('render.yaml is free, holds no secret and completes a hosted configuration', () => {
  const file = readFileSync(new URL('../../../render.yaml', import.meta.url), 'utf8');
  const { services, databases } = parse(file);
  assert.equal(databases, undefined);
  assert.equal(services.length, 1);
  const [service] = services;
  assert.equal(service.plan, 'free');
  assert.equal(service.autoDeployTrigger, 'off');

  const env: NodeJS.ProcessEnv = { CRYPTOCHAT_DEPLOYMENT: 'hosted', CRYPTOCHAT_PORT: '8080' };
  const asked: string[] = [];
  for (const { key, value, sync } of service.envVars) {
    if (sync === false) asked.push(key);
    else env[key] = value;
  }
  assert.deepEqual(asked.sort(), [
    'CRYPTOCHAT_DATABASE_URL',
    'CRYPTOCHAT_MAIL_FROM',
    'CRYPTOCHAT_PUBLIC_ORIGIN',
    'CRYPTOCHAT_SMTP_PASSWORD',
    'CRYPTOCHAT_SMTP_USER',
  ]);
  const config = readConfig({
    ...env,
    CRYPTOCHAT_PUBLIC_ORIGIN: 'https://chat.example.invalid',
    CRYPTOCHAT_DATABASE_URL:
      'postgresql://owner:invented@db.example.invalid/app?sslmode=require&channel_binding=require',
    CRYPTOCHAT_SMTP_USER: 'invented',
    CRYPTOCHAT_SMTP_PASSWORD: 'invented',
    CRYPTOCHAT_MAIL_FROM: 'CryptoChat <sender@example.invalid>',
  });
  assert.equal(Number(env.PORT), config.port);
  assert.deepEqual(config.signIn, { open: true, allowlist: [] });
  assert.ok(config.mail.kind === 'smtp');
  assert.equal(config.mail.smtp.tls, 'starttls');
  // The free plan blocks outbound traffic on these.
  assert.ok(![25, 465, 587].includes(config.mail.smtp.port));
});
