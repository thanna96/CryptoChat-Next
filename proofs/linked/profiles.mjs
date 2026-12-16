import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, webkit } from '@playwright/test';

const here = fileURLToPath(new URL('.', import.meta.url));

// Remove only the pool created on a previously empty disposable origin. The
// SDK worker must release its file handles before the entry can be removed.
async function dispose([context, origin]) {
  try {
    if (!origin) return;
    await context.setOffline(false);
    const blank = await context.newPage();
    for (const page of context.pages()) if (page !== blank) await page.close();
    await blank.goto(origin);
    await blank.evaluate(async () => {
      const root = await globalThis.navigator.storage.getDirectory();
      for await (const name of root.keys()) {
        if (name === 'core-crypto-sahpool') await root.removeEntry(name, { recursive: true });
      }
    });
  } finally {
    await context.close();
  }
}

export async function profiles(t, engine) {
  const root = await mkdtemp(join(tmpdir(), 'cryptochat-linked-'));
  const contexts = new Map();
  t.after(async () => {
    const results = await Promise.allSettled([...contexts].map(dispose));
    await rm(root, { recursive: true, force: true });
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  });
  const stage = execFileSync('sh', [join(here, '../bindings/prepare.sh'), 'browser'], {
    env: { ...process.env, TMPDIR: root },
    encoding: 'utf8',
  }).trim();
  // On macOS WebKit, a second persistent profile on the same origin
  // encountered an existing SQLCipher store. Separate both origins and paths.
  const port = randomInt(30000, 64000);
  const assets = new Map([
    ['device.js', join(here, 'device.js')],
    ['history.mjs', join(here, 'history.mjs')],
    ['store.js', join(here, '../interop/browser/store.js')],
    ...['corecrypto.js', 'worker.js', 'core_crypto_ffi.wasm'].map((file) => [
      'wire/' + file,
      join(stage, 'web/wire', file),
    ]),
  ]);
  return async (label, profile = label) => {
    const context = await { chromium, webkit }[engine].launchPersistentContext(
      join(root, profile),
      {
        serviceWorkers: 'block',
      },
    );
    const origin = 'http://127.0.0.1:' + (port + contexts.size) + '/';
    contexts.set(context, null);
    if (contexts.size === 1) t.diagnostic(engine + ' ' + context.browser().version());
    // Fulfill all assets locally. There is no server, network relay or demo page.
    await context.route('**/*', (route) => {
      const url = route.request().url();
      if (url === origin)
        return route.fulfill({ contentType: 'text/html', body: '<p>Local fixture</p>' });
      const path = url.startsWith(origin) && assets.get(url.slice(origin.length));
      if (!path) return route.abort();
      const contentType = path.endsWith('.wasm') ? 'application/wasm' : 'text/javascript';
      return route.fulfill({ path, contentType });
    });
    const location = 'linked-' + randomUUID();
    let page = await context.newPage();
    const call = (method, ...args) =>
      page.evaluate(
        async ([method, args]) => (await import('./device.js'))[method](...args),
        [method, args],
      );
    await page.goto(origin);
    const empty = await page.evaluate(async () => {
      const root = await globalThis.navigator.storage.getDirectory();
      return (await root.keys().next()).done;
    });
    assert.ok(empty, 'Refusing to reuse an origin with existing files');
    contexts.set(context, origin);
    const hash = await call('start', label, location, true);
    return {
      call,
      hash,
      async disconnect() {
        await page.close();
        await context.setOffline(true);
      },
      async restore() {
        await context.setOffline(false);
        page = await context.newPage();
        await page.goto(origin);
        assert.deepEqual(await call('start', label, location, false), hash);
      },
    };
  };
}
