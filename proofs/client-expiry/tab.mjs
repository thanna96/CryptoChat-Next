// Playwright emulates focus for every page. Launch its bundled Chromium directly
// with a new profile to exercise a real tab switch without that emulation.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from '@playwright/test';

const files = new Map();
for (const name of ['store.js', 'policy.js', 'page.js', 'tab.js']) {
  files.set('/' + name, await readFile(new URL(name, import.meta.url)));
}
const app =
  '<!doctype html><div id="preview"></div><div id="body"></div>' +
  [...files.keys()].map((src) => '<script src="' + src + '"></script>').join('');
const park = `<!doctype html><script>
  const wait = () => new Promise(resolve => setTimeout(resolve, 250));
  (async () => {
    await wait();
    const first = opener.hiddenState();
    await wait();
    const second = opener.hiddenState();
    await fetch('/hidden', { method: 'POST', body: JSON.stringify([first, second]) });
    close();
  })();
</script>`;

const grant = {
  id: 'sample',
  epoch: 1,
  accepted: 0,
  read: 0,
  body: 'Local text',
  preview: 'Sample',
};
// A known deadline, then a later local read shortened by an earlier companion read on return.
const week = 7 * 86400;
const other = {
  id: 'later',
  epoch: 1,
  accepted: week,
  read: week + 10,
  body: 'Later text',
  preview: 'Later',
};
const steps = [
  { now: 1, grant },
  { now: week - 1 },
  { now: week },
  { now: 2 * week - 1, grant: other },
  {
    now: 2 * week,
    sync: { indicators: false, read: { source: 'companion', id: other.id, at: week } },
  },
];
const expected = [grant, grant, null, other, null];
const hidden = [];
const result = Promise.withResolvers();
const server = createServer(async (request, response) => {
  const path = request.url;
  const reply = (type, body) =>
    response.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }).end(body);
  try {
    if (request.headers.host !== server.address().address + ':' + server.address().port) {
      return response.writeHead(403).end();
    }
    if (path === '/app' || path === '/park')
      return reply('text/html', path === '/app' ? app : park);
    if (files.has(path)) return reply('text/javascript', files.get(path));
    if (path === '/clock') {
      const index = hidden.length;
      return reply(
        'application/json',
        JSON.stringify({
          seq: index + 1,
          epoch: 1,
          view: 'sender',
          ...steps[index],
        }),
      );
    }
    if (
      request.method !== 'POST' ||
      request.headers.origin !== origin ||
      !['/hidden', '/result'].includes(path)
    )
      return response.writeHead(403).end();
    let body = '';
    for await (const chunk of request) {
      body += chunk;
      if (body.length > 8192) return response.writeHead(413).end();
    }
    if (path === '/hidden') hidden.push(JSON.parse(body));
    else result.resolve(JSON.parse(body));
    response.writeHead(204).end();
  } catch (error) {
    result.reject(error);
    response.writeHead(500).end();
  }
});
const folder = await mkdtemp(join(tmpdir(), 'synthetic-tab-'));
let child, origin;
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'http://127.0.0.1:' + server.address().port;
  child = spawn(
    chromium.executablePath(),
    [
      '--headless=new',
      '--mute-audio',
      '--disable-popup-blocking',
      '--disable-background-networking',
      '--disable-default-apps',
      '--disable-sync',
      '--metrics-recording-only',
      '--no-first-run',
      '--no-default-browser-check',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      '--user-data-dir=' + folder,
      origin + '/app',
    ],
    { stdio: 'ignore' },
  );
  child.once('error', result.reject);
  child.once('exit', () => result.reject(Error('Chromium closed before reporting')));
  const frames = await Promise.race([
    result.promise,
    delay(30000, null, { ref: false }).then(() => {
      throw Error('Tab check timed out');
    }),
  ]);
  assert.equal(frames.length, steps.length);
  assert.equal(hidden.length, steps.length - 1);
  for (const [first, second] of hidden) {
    assert.equal(first.hidden && first.blank, true);
    assert.ok(first.rendered > 0);
    assert.deepEqual(second, first);
  }
  for (const [index, frame] of frames.entries()) {
    assert.equal(frame.firstBlank && frame.trusted, true);
    assert.equal(frame.body, expected[index]?.body ?? '');
    assert.equal(frame.preview, expected[index]?.preview ?? '');
    assert.deepEqual(frame.stored, expected[index]);
    if (!index) continue;
    assert.ok(['focus', 'visibilitychange'].includes(frame.signal));
    assert.deepEqual(frame.transitions, [
      ['hidden', true, true],
      ['visible', true, true],
    ]);
  }
  console.log('Passed four trusted Chromium tab switches, paused rendering and both expiry paths');
} finally {
  if (child?.pid && child.exitCode == null && !child.signalCode) {
    const exit = once(child, 'exit');
    child.kill('SIGTERM');
    const force = setTimeout(() => child.kill('SIGKILL'), 5000);
    try {
      await exit;
    } finally {
      clearTimeout(force);
    }
  }
  server.close();
  server.closeAllConnections();
  await rm(folder, { recursive: true, force: true, maxRetries: 3 });
}
