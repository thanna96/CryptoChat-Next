import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { build, cover } from './simulator.mjs';
import { verifyReturn } from './safari-observations.mjs';

const safari = 'com.apple.mobilesafari';
const sim = (...args) =>
  execFileSync('xcrun', ['simctl', ...args], {
    timeout: 180000,
    encoding: 'utf8',
    killSignal: 'SIGKILL',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
const files = new Map();
for (const name of ['policy.js', 'store.js', 'page.js', 'safari.js']) {
  files.set(name, await readFile(new URL(name, import.meta.url)));
}
const app =
  '<!doctype html><title>Local expiry check</title><div id="preview"></div><div id="body"></div>' +
  [...files.keys()].map((name) => '<script src="./' + name + '"></script>').join('');
const known = {
  epoch: 1,
  id: 'known',
  accepted: 0,
  read: 0,
  body: 'Synthetic text',
  preview: 'First',
};
// A later local read, then an earlier companion read that ends it on return.
const week = 7 * 86400;
const next = {
  epoch: 1,
  id: 'other',
  accepted: week,
  read: week + 1,
  body: 'Another sample',
  preview: 'Second',
};
const steps = [
  { now: 1, grant: known },
  { now: week - 1 },
  { now: week },
  { now: week + 1, grant: next },
  {
    now: 2 * week,
    sync: { indicators: false, read: { id: next.id, source: 'companion', at: week } },
  },
];
const expected = [known, known, null, next, null];

async function fixture() {
  const base = '/' + randomUUID() + '/';
  const ready = Promise.withResolvers();
  const frames = steps.map(() => Promise.withResolvers());
  const blanks = steps.map(() => Promise.withResolvers());
  let index = 0,
    origin,
    progress = 'no request';
  const server = createServer(async (req, res) => {
    const reply = (type, body) =>
      res
        .writeHead(200, {
          'Content-Type': type,
          'Cache-Control': 'no-store',
          'Content-Security-Policy':
            "default-src 'self'; frame-ancestors 'none'; object-src 'none'",
        })
        .end(body);
    const deny = (status = 403) => res.writeHead(status).end();
    try {
      if (req.headers.host !== origin.slice(7)) return deny();
      if (req.method === 'GET' && req.url === '/clock') {
        const current = index;
        progress = 'waiting for blank frame ' + (current + 1);
        await blanks[current].promise;
        progress = 'served clock ' + (current + 1);
        return reply(
          'application/json',
          JSON.stringify({ epoch: 1, view: 'sender', seq: current + 1, ...steps[current] }),
        );
      }
      if (!req.url.startsWith(base)) return deny();
      const path = req.url.slice(base.length);
      if (req.method === 'GET') {
        progress = 'requested ' + path;
        if (path === 'ready')
          return reply('text/html', '<!doctype html><script src="./ready.js"></script>');
        if (path === 'ready.js') {
          ready.resolve(true);
          return reply('text/javascript', '');
        }
        if (path === 'app') return reply('text/html', app);
        if (files.has(path)) return reply('text/javascript', files.get(path));
      }
      if (
        req.method !== 'POST' ||
        !['blank', 'result'].includes(path) ||
        req.headers.origin !== origin ||
        req.headers['content-type'] !== 'application/json'
      )
        return deny();
      let json = '';
      for await (const data of req) {
        json += data;
        if (json.length > 8192) return deny(413);
      }
      const frame = JSON.parse(json);
      progress = path + ' ' + frame.sequence;
      if (frame.failed) blanks[index].resolve(null);
      if (path === 'blank') blanks[index].resolve(frame);
      else frames[index].resolve(frame);
      res.writeHead(204).end();
    } catch {
      deny(500);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'http://127.0.0.1:' + server.address().port;
  return {
    url: origin + base,
    ready: () => Promise.race([ready.promise, delay(30000, false, { ref: false })]),
    progress: () => progress,
    move: (i) => {
      index = i;
    },
    observe: (i) =>
      Promise.race([
        Promise.all([blanks[i].promise, frames[i].promise]),
        delay(30000, null, { ref: false }).then(() => {
          throw Error('Timeout waiting for observation ' + (i + 1) + ', ' + progress);
        }),
      ]),
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}

// Keep the Safari application state separate from the page's lifecycle.
// A background role and trusted hidden event do not prove OS suspension.
async function background(device, pid) {
  // Sample only the last three seconds of this four-second interval.
  await delay(4000);
  const target = 'app<' + safari + '(';
  const lines = sim(
    'spawn',
    device,
    'log',
    'show',
    '--last',
    '3s',
    '--style',
    'compact',
    '--predicate',
    'process == "runningboardd" AND eventMessage CONTAINS "' + target + '"',
  ).split('\n');
  const last = lines.findLast((line) => line.includes('Calculated state for ' + target));
  if (
    last?.includes('running-suspended') &&
    lines.some((line) => line.includes('>:' + pid + '] Suspending task.'))
  ) {
    return 'application suspended';
  }
  if (last?.includes('running-active (role: Background)')) return 'active in background';
  return 'application state unconfirmed';
}

async function check(device, server) {
  const launch = (name) => Number(sim('launch', device, name).split(': ').at(-1));
  const preflight = () => {
    sim('openurl', device, server.url + 'ready');
    return server.ready();
  };
  if (!(await preflight())) {
    console.log('Cold start stalled on ' + server.progress());
    sim('terminate', device, safari);
    assert.ok(await preflight(), 'Safari failed its readiness check');
  }
  sim('openurl', device, server.url + 'app');
  let instance, pid;
  for (const [i, copy] of expected.entries()) {
    if (i) {
      const coverPid = launch(cover);
      assert.ok(Number.isSafeInteger(coverPid) && coverPid > 0 && coverPid !== pid);
      console.log('Safari', await background(device, pid));
      server.move(i);
      assert.equal(launch(safari), pid, 'Safari returned in a different process');
    }
    const [blank, frame] = await server.observe(i);
    assert.ok(!frame.failed, 'Safari could not record the DOM or IndexedDB result');
    if (!i) {
      instance = frame.instance;
      pid = launch(safari);
      assert.ok(Number.isSafeInteger(pid) && pid > 0);
    }
    verifyReturn({
      instance,
      sequence: i + 1,
      blank,
      frame,
      previous: expected[i - 1] ?? null,
      copy,
      deadline: [week, week, undefined, 2 * week + 1, undefined][i],
    });
    console.log(
      'Verified',
      i + 1,
      frame.activation.signal,
      frame.transitions,
      copy?.id ?? 'expired',
    );
  }
}

if (process.platform !== 'darwin' || process.arch !== 'arm64')
  throw Error('Requires Apple silicon and Xcode');
const folder = await mkdtemp(join(tmpdir(), 'expiry-safari-'));
let device, server;
try {
  await build(folder);
  device = sim(
    'create',
    'Temporary Safari expiry',
    'com.apple.CoreSimulator.SimDeviceType.iPhone-17',
  );
  sim('bootstatus', device, '-b');
  console.log('iOS simulator', sim('getenv', device, 'SIMULATOR_RUNTIME_VERSION'));
  sim('install', device, join(folder, cover + '.app'));
  server = await fixture();
  await check(device, server);
  console.log('Passed four background returns in one preserved Safari document');
} finally {
  server?.close();
  if (device) {
    for (const action of ['shutdown', 'delete']) {
      try {
        sim(action, device);
      } catch {
        console.error('Simulator cleanup failed:', action);
        process.exitCode = 1;
      }
    }
  }
  await rm(folder, { recursive: true, force: true });
}
