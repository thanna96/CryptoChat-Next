/* eslint-disable @typescript-eslint/no-explicit-any */
// Runs src/main.ts in hosted mode as its own process, configured only by the environment, the
// way a container would. Checks that it refuses development settings, that a whole journey
// leaves no address, code, username, message or ciphertext in its output, and that SIGTERM stops
// it cleanly with a long poll open.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { startCluster } from '../src/cluster.ts';
import { freePort, publicHost } from './hosted.ts';
import { uuid7 } from './harness.ts';
import { fakeSmtp, until } from './smtp.ts';
import { makeCertificates } from './tls.ts';

const main = fileURLToPath(new URL('../src/main.ts', import.meta.url));

test('the hosted process refuses a development setting before it touches anything', () => {
  const result = spawnSync(process.execPath, [main], {
    env: {
      PATH: process.env.PATH,
      CRYPTOCHAT_DEPLOYMENT: 'hosted',
      CRYPTOCHAT_PUBLIC_ORIGIN: 'https://chat.example.invalid',
      CRYPTOCHAT_PROXY_HOPS: '1',
      CRYPTOCHAT_DATABASE_URL: 'postgres://cryptochat@127.0.0.1:1/cryptochat',
      CRYPTOCHAT_SMTP_HOST: 'smtp.example.invalid',
      CRYPTOCHAT_MAIL_FROM: 'sign-in@example.invalid',
      CRYPTOCHAT_CLOCK: 'adjustable',
    },
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.equal(result.status, 1);
  assert.equal(
    result.stderr.trim(),
    'CRYPTOCHAT_CLOCK is a development setting. Hosted mode refuses it.',
  );
});

test('a hosted journey logs nothing personal and SIGTERM stops it cleanly', async (t) => {
  const root = mkdtempSync('/tmp/cryptochat-test-');
  const certs = makeCertificates(root);
  const pgPort = await freePort();
  const cluster = startCluster(join(root, 'data'), {
    log: join(root, 'server.log'),
    tcp: { port: pgPort, cert: certs.certFile, key: certs.keyFile },
  });
  const smtp = await fakeSmtp({ key: certs.key, cert: certs.cert, mode: 'implicit' });
  const port = await freePort();
  const people = ['ada_proc', 'bea_proc'].map((name) => ({
    name,
    email: `${name}@example.invalid`,
  }));
  const child = spawn(process.execPath, [main], {
    env: {
      PATH: process.env.PATH,
      CRYPTOCHAT_DEPLOYMENT: 'hosted',
      CRYPTOCHAT_PUBLIC_ORIGIN: 'https://' + publicHost,
      CRYPTOCHAT_PROXY_HOPS: '1',
      CRYPTOCHAT_LISTEN_HOST: '127.0.0.1',
      CRYPTOCHAT_PORT: String(port),
      CRYPTOCHAT_DATABASE_URL: `postgres://${cluster.user}@127.0.0.1:${pgPort}/${cluster.database}?sslmode=require`,
      CRYPTOCHAT_DATABASE_CA_FILE: certs.caFile,
      CRYPTOCHAT_SMTP_HOST: '127.0.0.1',
      CRYPTOCHAT_SMTP_PORT: String(smtp.port),
      CRYPTOCHAT_SMTP_TLS: 'implicit',
      CRYPTOCHAT_SMTP_CA_FILE: certs.caFile,
      CRYPTOCHAT_MAIL_FROM: 'CryptoChat <sign-in@example.invalid>',
      CRYPTOCHAT_SIGN_IN_ALLOWLIST: people.map((p) => p.email).join(','),
      CRYPTOCHAT_WEB_ROOT: join(root, 'web'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  t.after(async () => {
    if (child.exitCode === null) child.kill('SIGKILL');
    await smtp.close();
    cluster.stop();
    rmSync(root, { recursive: true, force: true });
  });
  await until(() => output.includes('listening') || child.exitCode !== null, 20_000);
  assert.match(output, /listening on 127\.0\.0\.1:\d+ for https:\/\/chat\.example\.invalid/);

  const call = (method: string, path: string, body?: unknown, session?: string, raw?: string) =>
    new Promise<{ status: number; body: any }>((done, failed) => {
      const text = raw ?? (body === undefined ? undefined : JSON.stringify(body));
      const req = request(
        {
          host: '127.0.0.1',
          port,
          path: '/api' + path,
          method,
          headers: {
            host: publicHost,
            'x-forwarded-proto': 'https',
            'x-forwarded-for': '203.0.113.20',
            ...(text ? { 'content-type': 'application/json' } : {}),
            ...(session ? { authorization: 'Bearer ' + session } : {}),
          },
        },
        (res) => {
          let data = '';
          res.on('data', (chunk) => (data += chunk));
          res.on('end', () => {
            let parsed: any = data;
            try {
              parsed = data ? JSON.parse(data) : null;
            } catch {
              // Not JSON.
            }
            done({ status: res.statusCode ?? 0, body: parsed });
          });
        },
      );
      req.on('error', failed);
      if (text) req.write(text);
      req.end();
    });

  const codes: string[] = [];
  const signed: { session: string; generation: number }[] = [];
  for (const person of people) {
    assert.equal((await call('POST', '/auth/code', { email: person.email })).status, 202);
    await until(() => smtp.received.some((m) => m.to.includes(person.email)));
    const mail = smtp.received.find((m) => m.to.includes(person.email))!;
    const code = /code is (\d{6})/.exec(mail.data)![1]!;
    codes.push(code);
    const verified = await call('POST', '/auth/verify', { email: person.email, code });
    assert.equal(verified.status, 200);
    assert.equal(
      (await call('POST', '/account', { grant: verified.body.grant, username: person.name }))
        .status,
      201,
    );
    const enrolled = await call('POST', '/installations', {
      grant: verified.body.grant,
      requestId: crypto.randomUUID(),
      kind: 'browser',
    });
    assert.equal(enrolled.status, 201);
    signed.push({
      session: enrolled.body.session,
      generation: enrolled.body.installation.generation,
    });
  }
  const [ada, bea] = signed as [(typeof signed)[0], (typeof signed)[0]];
  const asked = await call('POST', '/contacts', { username: 'bea_proc' }, ada.session);
  assert.equal(asked.status, 201);
  const conversation = asked.body.conversationId;
  await call('POST', `/contacts/${conversation}/accept`, undefined, bea.session);
  await call(
    'POST',
    `/contacts/${conversation}/verified`,
    { peerGeneration: bea.generation },
    ada.session,
  );
  await call(
    'POST',
    `/contacts/${conversation}/verified`,
    { peerGeneration: ada.generation },
    bea.session,
  );
  const marker = 'SyntheticCiphertextMarker7731';
  const sent = await call(
    'PUT',
    `/conversations/${conversation}/messages/${uuid7(Math.floor(Date.now() / 1000))}`,
    { ciphertext: { type: 'm.room.encrypted', body: marker } },
    ada.session,
  );
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const synced = await call('GET', '/sync', undefined, bea.session);
  assert.ok(JSON.stringify(synced.body).includes(marker));

  // Hostile and malformed input that carries the same values.
  await call('GET', '/users/' + marker, undefined, ada.session);
  await call(
    'POST',
    '/auth/verify',
    undefined,
    undefined,
    `{"email":"${people[0]!.email}","code":`,
  );
  await call('POST', '/auth/code', undefined, undefined, `{"email":"${marker}\\u0000"}`);
  await call(
    'PUT',
    `/conversations/${marker}/messages/${marker}`,
    { ciphertext: marker },
    ada.session,
  );
  await call('POST', '/contacts', { username: people[1]!.email }, ada.session);
  await call('POST', `/contacts/${conversation}/report`, { reason: marker }, bea.session);
  await call('GET', '/sync?since=' + marker, undefined, ada.session);

  // A long poll is open when the platform asks the process to stop.
  const cursor = synced.body.next;
  const poll = call('GET', `/sync?since=${cursor}&wait=25`, undefined, bea.session).catch(
    (error: Error) => ({ status: -1, body: error.message }),
  );
  await new Promise((done) => setTimeout(done, 300));
  const stopped = Date.now();
  child.kill('SIGTERM');
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, output);
  assert.ok(Date.now() - stopped < 5000, 'stopped promptly');
  await poll;

  for (const value of [
    ...people.flatMap((p) => [p.email, p.name]),
    ...codes,
    marker,
    'example.invalid>',
  ]) {
    assert.ok(!output.includes(value), `the output contains ${value}:\n${output}`);
  }
});
