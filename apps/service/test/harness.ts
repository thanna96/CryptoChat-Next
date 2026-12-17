/* eslint-disable @typescript-eslint/no-explicit-any */
// Starts a disposable PostgreSQL cluster and the real HTTP service on an ephemeral port.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { Clock } from '../src/clock.ts';
import { startCluster } from '../src/cluster.ts';
import { startService, type Service } from '../src/service.ts';

export type Harness = {
  service: Service;
  base: string;
  clock: Clock;
  call(
    method: string,
    path: string,
    options?: { body?: unknown; session?: string },
  ): Promise<{ status: number; body: any }>;
  signIn(email: string, username?: string): Promise<{ grant: string; body: any }>;
  person(name: string, kind?: 'browser' | 'iphone'): Promise<Person>;
  connect(a: Person, b: Person): Promise<string>;
};

export type Person = {
  name: string;
  email: string;
  session: string;
  accountId: string;
  installationId: string;
  generation: number;
  userId: string;
  deviceId: string;
};

const many = { count: 100_000, seconds: 60 };

export async function harness(t: TestContext, options: { rateLimits?: object } = {}) {
  const root = mkdtempSync('/tmp/cryptochat-test-');
  const cluster = startCluster(join(root, 'data'), { log: join(root, 'server.log') });
  // Hold the clock still. A real clock can cross a second boundary between two calls and expire
  // a message that a test placed one second before its deadline. Tests move time with `offset`.
  const started = Math.floor(Date.now() / 1000);
  const clock: Clock = {
    offset: 0,
    now() {
      return started + this.offset;
    },
  };
  const service = await startService({
    databaseHost: cluster.socket,
    database: cluster.database,
    databaseUser: cluster.user,
    port: 0,
    mailSink: true,
    clock,
    sweepMs: 0,
    webRoot: join(root, 'web'),
    rateLimits: { code: many, verify: many, lookup: many, request: many, ...options.rateLimits },
  });
  t.after(async () => {
    await service.close();
    cluster.stop();
    rmSync(root, { recursive: true, force: true });
  });
  const base = service.url;

  const call: Harness['call'] = async (method, path, options = {}) => {
    const headers: Record<string, string> = {};
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    if (options.session) headers.authorization = 'Bearer ' + options.session;
    const response = await fetch(base + '/api' + path, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };

  async function latestCode(email: string) {
    const response = await fetch(base + '/dev/mail.json');
    const { messages } = (await response.json()) as { messages: { to: string; code: string }[] };
    const message = messages.find((m) => m.to === email);
    assert.ok(message, 'a code was delivered to the sink');
    return message.code;
  }

  async function signIn(email: string, username?: string) {
    assert.equal((await call('POST', '/auth/code', { body: { email } })).status, 202);
    const code = await latestCode(email);
    const verified = await call('POST', '/auth/verify', { body: { email, code } });
    assert.equal(verified.status, 200, JSON.stringify(verified.body));
    if (username && !verified.body.account) {
      const created = await call('POST', '/account', {
        body: { grant: verified.body.grant, username },
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
    }
    return { grant: verified.body.grant as string, body: verified.body };
  }

  async function person(name: string, kind: 'browser' | 'iphone' = 'browser'): Promise<Person> {
    const email = name + '@example.invalid';
    const { grant } = await signIn(email, name);
    const enrolled = await call('POST', '/installations', {
      body: { grant, requestId: crypto.randomUUID(), kind },
    });
    assert.equal(enrolled.status, 201, JSON.stringify(enrolled.body));
    return fromEnrollment(name, email, enrolled.body);
  }

  async function connect(a: Person, b: Person) {
    const asked = await call('POST', '/contacts', {
      session: a.session,
      body: { username: b.name },
    });
    assert.equal(asked.status, 201);
    const id = asked.body.conversationId as string;
    assert.equal(
      (await call('POST', `/contacts/${id}/accept`, { session: b.session })).status,
      200,
    );
    const one = await call('POST', `/contacts/${id}/verified`, {
      session: a.session,
      body: { peerGeneration: b.generation },
    });
    assert.equal(one.status, 200, JSON.stringify(one.body));
    const two = await call('POST', `/contacts/${id}/verified`, {
      session: b.session,
      body: { peerGeneration: a.generation },
    });
    assert.equal(two.body.canMessage, true);
    return id;
  }

  return { service, base, clock, call, signIn, person, connect } satisfies Harness;
}

export function fromEnrollment(name: string, email: string, body: any): Person {
  return {
    name,
    email,
    session: body.session,
    accountId: body.accountId,
    installationId: body.installation.installationId,
    generation: body.installation.generation,
    userId: body.cryptoUserId,
    deviceId: body.cryptoDeviceId,
  };
}

/** A version 7 UUID for a time in whole seconds. */
export function uuid7(seconds: number) {
  const ms = BigInt(seconds) * 1000n + BigInt(Math.floor(Math.random() * 1000));
  const hex = ms.toString(16).padStart(12, '0');
  const random = crypto.randomUUID().replaceAll('-', '');
  return (
    hex.slice(0, 8) +
    '-' +
    hex.slice(8, 12) +
    '-7' +
    random.slice(13, 16) +
    '-' +
    ((parseInt(random[16]!, 16) & 0x3) | 0x8).toString(16) +
    random.slice(17, 20) +
    '-' +
    random.slice(20, 32)
  );
}
