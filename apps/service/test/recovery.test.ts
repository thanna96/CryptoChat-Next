/* eslint-disable @typescript-eslint/no-explicit-any */
// Recovery and teardown: an unclean database stop keeps every deletion and access decision, a
// crash leaves nothing that stops the next start, `npm run live` cleans up after itself, and two
// environments cannot read each other's data.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { limits } from '@cryptochat/contracts/live';
import { commandLine, startCluster } from '../src/cluster.ts';
import { fromEnrollment } from './harness.ts';
import { uuid7 } from './harness.ts';
import { stack } from './stack.ts';

const until = async (check: () => boolean | Promise<boolean>, what: string) => {
  // Waits for a condition, not for time. The bound only stops a broken test from hanging.
  for (let i = 0; i < 600; i += 1) {
    if (await check()) return;
    await new Promise((done) => setTimeout(done, 25));
  }
  assert.fail('timed out waiting for ' + what);
};

const postmaster = (data: string) => {
  const lines = readFileSync(join(data, 'postmaster.pid'), 'utf8').split('\n');
  return { pid: Number(lines[0]), socket: lines[4]! };
};

test('an unclean database stop keeps retirements, deletions, holds, blocks and verification', async (t) => {
  const s = await stack(t);
  const ada = await s.person('ada');
  let bea = await s.person('bea');
  const cy = await s.person('cyn');
  const dee = await s.person('dee');
  const eve = await s.person('eve');
  const conversation = await s.connect(ada, bea);
  const send = async (marker: string) => {
    const id = uuid7(s.clock.now());
    const sent = await s.call('PUT', `/conversations/${conversation}/messages/${id}`, {
      session: ada.session,
      body: { ciphertext: { opaque: marker } },
    });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    return id;
  };

  // A message read and then expired.
  const expired = await send('marker-expired');
  await s.call('GET', '/sync', { session: bea.session });
  const read = await s.call('POST', `/messages/${expired}/read`, {
    session: bea.session,
    body: { readAt: s.clock.now() },
  });
  assert.equal(read.status, 200, JSON.stringify(read.body));
  s.clock.offset += limits.readSeconds;
  assert.equal(
    (await s.call('GET', '/sync', { session: ada.session })).body.updates.find(
      (u: any) => u.messageId === expired,
    ).cleared,
    true,
  );
  // A message cleared by replacing the installation it was addressed to.
  const retiredCopy = await send('marker-retired');
  const oldBea = bea;
  const { grant } = await s.signIn(bea.email);
  const replaced = await s.call('POST', '/installations', {
    body: {
      grant,
      requestId: crypto.randomUUID(),
      kind: 'browser',
      replace: {
        installationId: bea.installationId,
        generation: bea.generation,
        acknowledgeReset: true,
      },
    },
  });
  assert.equal(replaced.status, 201, JSON.stringify(replaced.body));
  bea = fromEnrollment('bea', bea.email, replaced.body);
  await s.verify(ada, bea, conversation);
  // A blocked request, a declined request and a deleted account.
  const blocked = await s.call('POST', '/contacts', {
    session: cy.session,
    body: { username: 'ada' },
  });
  await s.call('POST', `/contacts/${blocked.body.conversationId}/block`, { session: ada.session });
  const declined = await s.call('POST', '/contacts', {
    session: dee.session,
    body: { username: 'ada' },
  });
  await s.call('POST', `/contacts/${declined.body.conversationId}/decline`, {
    session: ada.session,
  });
  assert.equal((await s.call('DELETE', '/account', { session: eve.session })).status, 204);

  await s.crash();

  // Retired and deleted stay so.
  assert.equal(
    (await s.call('GET', '/me', { session: oldBea.session })).body.error.code,
    'installation_retired',
  );
  assert.equal((await s.call('GET', '/me', { session: eve.session })).status, 401);
  assert.equal((await s.call('GET', '/users/eve', { session: ada.session })).status, 404);
  // Cleared and expired copies stay gone and cannot be sent again.
  const updates = (await s.call('GET', '/sync', { session: ada.session })).body.updates;
  for (const id of [expired, retiredCopy]) {
    assert.equal(updates.find((u: any) => u.messageId === id)?.cleared ?? true, true);
    const again = await s.call('PUT', `/conversations/${conversation}/messages/${id}`, {
      session: ada.session,
      body: { ciphertext: { opaque: 'marker-again' } },
    });
    assert.notEqual(again.status, 200, 'a cleared message cannot be sent again');
  }
  assert.deepEqual((await s.call('GET', '/sync', { session: bea.session })).body.messages, []);
  const leaked = await s.service.context.db.query(
    "select count(*)::int as n from messages where ciphertext::text like '%marker%'",
  );
  assert.equal(leaked.rows[0].n, 0, 'no payload came back');
  // Verification, the block and the decline hold.
  const contacts = (await s.call('GET', '/contacts', { session: ada.session })).body;
  assert.equal(contacts.find((c: any) => c.username === 'bea').canMessage, true);
  assert.equal(contacts.find((c: any) => c.username === 'cyn').state, 'blocked');
  assert.equal(
    (await s.call('POST', '/contacts', { session: dee.session, body: { username: 'ada' } })).status,
    403,
  );
  // Withdrawing the blocked request leaves the block in place.
  await s.call('POST', `/contacts/${blocked.body.conversationId}/cancel`, { session: cy.session });
  const retried = await s.call('POST', '/contacts', {
    session: cy.session,
    body: { username: 'ada' },
  });
  assert.equal(retried.body.state, 'outgoing');
  const still = (await s.call('GET', '/contacts', { session: ada.session })).body;
  assert.equal(still.find((c: any) => c.username === 'cyn').state, 'blocked');
});

test('a stale postmaster.pid and old socket directory do not stop the next start', async (t) => {
  const root = mkdtempSync('/tmp/cryptochat-test-');
  const sleeper = spawn('sleep', ['300'], { stdio: 'ignore' });
  t.after(() => {
    sleeper.kill();
    rmSync(root, { recursive: true, force: true });
  });
  const data = join(root, 'data');
  let cluster = startCluster(data, { log: join(root, 'server.log') });
  cluster.stop();
  // As after a crash and a reboot: the recorded number now belongs to an unrelated process, and
  // the socket directory of the last start is still there.
  const staleSocket = mkdtempSync('/tmp/cryptochat-pg-');
  writeFileSync(
    join(data, 'postmaster.pid'),
    [sleeper.pid, data, '0', '5432', staleSocket, '', '0 0', 'ready', ''].join('\n'),
  );
  cluster = startCluster(data, { log: join(root, 'server.log') });
  t.after(() => cluster.stop());
  assert.equal(sleeper.exitCode, null, 'the unrelated process was not signalled');
  assert.equal(sleeper.signalCode, null);
  assert.equal(existsSync(staleSocket), false, 'the old socket directory is gone');
  assert.notEqual(postmaster(data).pid, sleeper.pid);

  // A cluster still running from an earlier start, as when the script that owned it was killed.
  const running = postmaster(data);
  const again = startCluster(data, { log: join(root, 'server.log') });
  assert.equal(commandLine(running.pid), null, 'the old postmaster stopped');
  assert.equal(existsSync(running.socket), false);
  cluster = again;
  cluster.stop();
  assert.equal(existsSync(cluster.socket), false);
  assert.equal(existsSync(join(data, 'postmaster.pid')), false);
});

test('two environments in different directories cannot use each other’s data', async (t) => {
  const one = await stack(t);
  const two = await stack(t);
  assert.notEqual(one.data, two.data);
  assert.notEqual(one.cluster.socket, two.cluster.socket);
  assert.equal(one.service.context.secret.equals(two.service.context.secret), false);
  const ada = await one.person('ada');
  // The same address and username are free in the other environment.
  const twin = await two.person('ada');
  assert.notEqual(twin.accountId, ada.accountId);
  assert.equal((await two.call('GET', '/me', { session: ada.session })).status, 401);
  const { grant } = await one.signIn('bea@example.invalid');
  const enrolled = await two.call('POST', '/installations', {
    body: { grant, requestId: crypto.randomUUID(), kind: 'browser' },
  });
  assert.equal(enrolled.body.error.code, 'grant_expired');
  await one.call('POST', '/auth/code', { body: { email: 'cy@example.invalid' } });
  const code = (await one.mail()).find((m) => m.to === 'cy@example.invalid')!.code;
  assert.equal(
    (await two.mail()).some((m) => m.to === 'cy@example.invalid'),
    false,
  );
  const crossed = await two.call('POST', '/auth/verify', {
    body: { email: 'cy@example.invalid', code },
  });
  assert.equal(crossed.body.error.code, 'code_invalid');
});

// --- npm run live --------------------------------------------------------------------------------

const script = fileURLToPath(new URL('../../../scripts/live.mjs', import.meta.url));

async function freePort() {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const port = (server.address() as { port: number }).port;
  await new Promise((done) => server.close(done));
  return port;
}

function live(local: string, web: string, port: number, ...args: string[]) {
  const proc = spawn(process.execPath, [script, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      CRYPTOCHAT_LOCAL_DIR: local,
      CRYPTOCHAT_WEB_ROOT: web,
      CRYPTOCHAT_PORT: String(port),
    },
  });
  let output = '';
  proc.stdout!.on('data', (chunk) => (output += chunk));
  proc.stderr!.on('data', (chunk) => (output += chunk));
  const exited = new Promise<number | null>((done) => proc.once('exit', (code) => done(code)));
  return { proc, exited, output: () => output };
}

const ready = (run: { output(): string; proc: ChildProcess }) =>
  until(() => run.output().includes('Press Ctrl+C') || run.proc.exitCode !== null, 'live to start');

test('npm run live stops cleanly, survives being killed and resets to nothing', async (t) => {
  const root = mkdtempSync('/tmp/cryptochat-test-');
  const local = join(root, 'local');
  const web = join(root, 'web');
  mkdirSync(web);
  writeFileSync(join(web, 'index.html'), '<!doctype html><title>Synthetic</title>');
  const port = await freePort();
  t.after(async () => {
    await live(local, web, port, '--reset').exited;
    rmSync(root, { recursive: true, force: true });
  });

  // Start and stop with Ctrl+C: nothing keeps running and only the data and its log remain.
  let run = live(local, web, port);
  await ready(run);
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/health`)).status, 200, run.output());
  const first = postmaster(join(local, 'postgres'));
  const service = Number(readFileSync(join(local, 'service.pid'), 'utf8'));
  run.proc.kill('SIGINT');
  assert.equal(await run.exited, 0, run.output());
  assert.equal(commandLine(first.pid), null);
  assert.equal(commandLine(service), null);
  assert.equal(existsSync(first.socket), false);
  assert.deepEqual(readdirSync(local).sort(), ['postgres', 'postgres.log']);

  // Killed outright: the service follows its parent, and the next start takes over the cluster.
  run = live(local, web, port);
  await ready(run);
  const killed = postmaster(join(local, 'postgres'));
  const orphan = Number(readFileSync(join(local, 'service.pid'), 'utf8'));
  run.proc.kill('SIGKILL');
  await run.exited;
  await until(() => commandLine(orphan) === null, 'the service to exit');
  assert.notEqual(commandLine(killed.pid), null, 'the cluster outlives a killed script');
  run = live(local, web, port);
  await ready(run);
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/health`)).status, 200, run.output());
  assert.equal(commandLine(killed.pid), null);
  assert.equal(existsSync(killed.socket), false);

  // A second script for the same directory is refused while the first runs.
  const second = live(local, web, port);
  assert.equal(await second.exited, 1);
  assert.match(second.output(), /already running/);

  // Reset stops the running script, its service and cluster, and deletes the directory.
  const last = postmaster(join(local, 'postgres'));
  const reset = live(local, web, port, '--reset');
  assert.equal(await reset.exited, 0, reset.output());
  assert.equal(await run.exited, 0);
  assert.equal(existsSync(local), false);
  assert.equal(commandLine(last.pid), null);
  assert.equal(existsSync(last.socket), false);
});
