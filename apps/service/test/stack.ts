/* eslint-disable @typescript-eslint/no-explicit-any */
// A disposable cluster and service that a test can restart, crash and inspect. The clock is held
// still, as in harness.ts, and moves only through `clock.offset`.
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';
import type { Clock } from '../src/clock.ts';
import { startCluster, stopCluster, type Cluster } from '../src/cluster.ts';
import { relaxedRateLimits, type RateLimits } from '../src/context.ts';
import { startService, type Service } from '../src/service.ts';
import { fromEnrollment, type Person } from './harness.ts';

export const migrationsDirectory = fileURLToPath(new URL('../migrations/', import.meta.url));
export const shippedMigrations = () =>
  readdirSync(migrationsDirectory)
    .filter((name) => name.endsWith('.sql'))
    .sort();

/** Copies the named shipped migrations and writes `extra` files into a new directory. */
export function migrationSet(root: string, names: string[], extra: Record<string, string> = {}) {
  const directory = mkdtempSync(join(root, 'migrations-'));
  for (const name of names) cpSync(join(migrationsDirectory, name), join(directory, name));
  for (const [name, sql] of Object.entries(extra)) writeFileSync(join(directory, name), sql);
  return directory;
}

export function heldClock(): Clock {
  const started = Math.floor(Date.now() / 1000);
  return {
    offset: 0,
    now() {
      return started + this.offset;
    },
  };
}

export type Stack = Awaited<ReturnType<typeof stack>>;

export async function stack(
  t: TestContext,
  options: { rateLimits?: Partial<RateLimits>; clock?: Clock; root?: string } = {},
) {
  const root = options.root ?? mkdtempSync('/tmp/cryptochat-test-');
  mkdirSync(root, { recursive: true });
  const data = join(root, 'data');
  const clock = options.clock ?? heldClock();
  let cluster: Cluster = startCluster(data, { log: join(root, 'server.log') });
  let service: Service | null = null;

  async function open() {
    service = await startService({
      databaseHost: cluster.socket,
      database: cluster.database,
      databaseUser: cluster.user,
      port: 0,
      mailSink: true,
      clock,
      sweepMs: 0,
      webRoot: join(root, 'web'),
      rateLimits: { ...relaxedRateLimits, ...options.rateLimits },
    });
    return service;
  }
  await open();

  const s = {
    root,
    data,
    clock,
    get cluster() {
      return cluster;
    },
    get service() {
      return service!;
    },
    get base() {
      return service!.url;
    },
    /** Stops the service and starts a new one on the same database. */
    async restart() {
      await service?.close();
      return open();
    },
    /**
     * Stops PostgreSQL without a checkpoint while the service is still connected, then starts the
     * cluster again, which replays the log, and a new service on it.
     */
    async crash() {
      stopCluster(cluster.bin, cluster.data, 'immediate');
      await service?.close().catch(() => undefined);
      service = null;
      cluster = startCluster(data, { log: join(root, 'server.log') });
      return open();
    },
    async call(method: string, path: string, init: { body?: unknown; session?: string } = {}) {
      const headers: Record<string, string> = {};
      if (init.body !== undefined) headers['content-type'] = 'application/json';
      if (init.session) headers.authorization = 'Bearer ' + init.session;
      const response = await fetch(service!.url + '/api' + path, {
        method,
        headers,
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
      });
      const text = await response.text();
      return { status: response.status, body: text ? JSON.parse(text) : (null as any) };
    },
    async mail(): Promise<{ to: string; code: string }[]> {
      return (await (await fetch(service!.url + '/dev/mail.json')).json()).messages;
    },
    async signIn(email: string, username?: string) {
      const asked = await s.call('POST', '/auth/code', { body: { email } });
      assert.equal(asked.status, 202, JSON.stringify(asked.body));
      const code = (await s.mail()).find((m) => m.to === email)!.code;
      const verified = await s.call('POST', '/auth/verify', { body: { email, code } });
      assert.equal(verified.status, 200, JSON.stringify(verified.body));
      if (username && !verified.body.account) {
        const created = await s.call('POST', '/account', {
          body: { grant: verified.body.grant, username },
        });
        assert.equal(created.status, 201, JSON.stringify(created.body));
      }
      return verified.body as { grant: string; account: any; installation: any };
    },
    async person(name: string): Promise<Person> {
      const email = name + '@example.invalid';
      const { grant } = await s.signIn(email, name);
      const enrolled = await s.call('POST', '/installations', {
        body: { grant, requestId: crypto.randomUUID(), kind: 'browser' },
      });
      assert.equal(enrolled.status, 201, JSON.stringify(enrolled.body));
      return fromEnrollment(name, email, enrolled.body);
    },
    async connect(a: Person, b: Person) {
      const asked = await s.call('POST', '/contacts', {
        session: a.session,
        body: { username: b.name },
      });
      assert.equal(asked.status, 201, JSON.stringify(asked.body));
      const id = asked.body.conversationId as string;
      const accepted = await s.call('POST', `/contacts/${id}/accept`, { session: b.session });
      assert.equal(accepted.status, 200);
      await s.verify(a, b, id);
      return id;
    },
    async verify(a: Person, b: Person, id: string) {
      for (const [me, peer] of [
        [a, b],
        [b, a],
      ] as const) {
        const done = await s.call('POST', `/contacts/${id}/verified`, {
          session: me.session,
          body: { peerGeneration: peer.generation },
        });
        assert.equal(done.status, 200, JSON.stringify(done.body));
      }
    },
    async stop() {
      await service?.close().catch(() => undefined);
      service = null;
      cluster.stop();
    },
  };
  t.after(async () => {
    await s.stop();
    if (!options.root) rmSync(root, { recursive: true, force: true });
  });
  return s;
}
