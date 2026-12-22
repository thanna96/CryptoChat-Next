/* eslint-disable @typescript-eslint/no-explicit-any */
// A hosted-mode service for tests: a disposable cluster reached over TCP with TLS, a fake SMTP
// server with TLS, and the real HTTP service configured as it would be behind a proxy.
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { startCluster, type Cluster } from '../src/cluster.ts';
import { startService, type Service, type ServiceOptions } from '../src/service.ts';
import { heldClock } from './stack.ts';
import { fakeSmtp, until, type FakeSmtp, type FakeSmtpOptions } from './smtp.ts';
import { makeCertificates, type Certificates } from './tls.ts';

export const origin = 'https://chat.example.invalid';
export const publicHost = 'chat.example.invalid';
export const from = 'CryptoChat <sign-in@example.invalid>';

export async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((done) => server.close(() => done()));
  return port;
}

export type HostedOptions = {
  smtp?: Partial<FakeSmtpOptions>;
  allowlist?: string[];
  open?: boolean;
  proxyHops?: number;
  clientHeader?: string;
};

export async function hosted(t: TestContext, options: HostedOptions = {}) {
  const root = mkdtempSync('/tmp/cryptochat-test-');
  const certs: Certificates = makeCertificates(root);
  const pgPort = await freePort();
  const cluster: Cluster = startCluster(join(root, 'data'), {
    log: join(root, 'server.log'),
    tcp: { port: pgPort, cert: certs.certFile, key: certs.keyFile },
  });
  const smtp: FakeSmtp = await fakeSmtp({
    key: certs.key,
    cert: certs.cert,
    mode: 'implicit',
    ...options.smtp,
  });
  const clock = heldClock();
  const logs: string[] = [];
  // A provider URL may ask for weaker TLS. The service ignores it and verifies anyway.
  const databaseUrl = `postgres://${cluster.user}@127.0.0.1:${pgPort}/${cluster.database}?sslmode=disable&channel_binding=require`;
  const serviceOptions = (): ServiceOptions => ({
    deployment: 'hosted',
    publicOrigin: origin,
    proxyHops: options.proxyHops ?? 1,
    clientHeader: options.clientHeader,
    databaseTarget: { url: databaseUrl, ca: certs.ca },
    port: 0,
    smtp: {
      host: '127.0.0.1',
      port: smtp.port,
      tls: options.smtp?.mode === 'implicit' || !options.smtp?.mode ? 'implicit' : 'starttls',
      user: 'synthetic-user',
      password: 'synthetic-placeholder',
      from,
      ca: certs.ca,
    },
    signIn: { open: options.open ?? false, allowlist: options.allowlist ?? [] },
    clock,
    sweepMs: 0,
    webRoot: join(root, 'web'),
    log: (line) => logs.push(line),
  });
  let service: Service = await startService(serviceOptions());
  t.after(async () => {
    await service.close().catch(() => undefined);
    await smtp.close();
    cluster.stop();
    rmSync(root, { recursive: true, force: true });
  });

  /** A request as the proxy would forward it: the public host, HTTPS and a client address. */
  async function call(
    method: string,
    path: string,
    init: { body?: unknown; session?: string; headers?: Record<string, string> } = {},
  ) {
    const headers: Record<string, string> = {
      host: publicHost,
      'x-forwarded-proto': 'https',
      'x-forwarded-for': '198.51.100.7',
      ...init.headers,
    };
    if (init.body !== undefined) headers['content-type'] = 'application/json';
    if (init.session) headers.authorization = 'Bearer ' + init.session;
    const response = await raw(path, {
      method,
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    const text = await response.text();
    let body: any = text;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      // An HTML page.
    }
    return { status: response.status, headers: response.headers, body };
  }

  /** Node's fetch refuses to set Host, so requests go through node:http. */
  async function raw(
    path: string,
    init: { method?: string; headers?: Record<string, string>; body?: string } = {},
  ) {
    const { request } = await import('node:http');
    return new Promise<Response>((done, failed) => {
      const req = request(
        {
          host: '127.0.0.1',
          port: service.port,
          path,
          method: init.method ?? 'GET',
          headers: init.headers,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            const headers = new Headers();
            for (const [name, value] of Object.entries(res.headers)) {
              if (value !== undefined)
                headers.set(name, Array.isArray(value) ? value.join(', ') : value);
            }
            const status = res.statusCode ?? 0;
            const body = status === 204 || status === 304 ? null : Buffer.concat(chunks);
            done(new Response(body, { status, headers }));
          });
        },
      );
      req.on('error', failed);
      if (init.body) req.write(init.body);
      req.end();
    });
  }

  /** The newest code mailed to `email`, read from what the fake SMTP server received. */
  async function mailedCode(email: string, after = 0) {
    await until(() => smtp.received.filter((m) => m.to.includes(email)).length > after);
    const mail = smtp.received.filter((m) => m.to.includes(email)).at(-1)!;
    return /sign-in code is (\d{6})/.exec(mail.data)![1]!;
  }

  async function signIn(email: string, username: string) {
    const before = smtp.received.filter((m) => m.to.includes(email)).length;
    const asked = await call('POST', '/api/auth/code', { body: { email } });
    if (asked.status !== 202) throw new Error('code request ' + asked.status);
    const code = await mailedCode(email, before);
    const verified = await call('POST', '/api/auth/verify', { body: { email, code } });
    if (verified.status !== 200) throw new Error('verify ' + JSON.stringify(verified.body));
    if (!verified.body.account) {
      const created = await call('POST', '/api/account', {
        body: { grant: verified.body.grant, username },
      });
      if (created.status !== 201) throw new Error('account ' + JSON.stringify(created.body));
    }
    const enrolled = await call('POST', '/api/installations', {
      body: { grant: verified.body.grant, requestId: crypto.randomUUID(), kind: 'browser' },
    });
    if (enrolled.status !== 201) throw new Error('enroll ' + JSON.stringify(enrolled.body));
    return { session: enrolled.body.session as string, code, accountId: enrolled.body.accountId };
  }

  async function restart() {
    await service.close();
    service = await startService(serviceOptions());
  }

  return {
    get service() {
      return service;
    },
    root,
    certs,
    cluster,
    pgPort,
    databaseUrl,
    smtp,
    clock,
    logs,
    call,
    raw,
    mailedCode,
    signIn,
    restart,
  };
}
