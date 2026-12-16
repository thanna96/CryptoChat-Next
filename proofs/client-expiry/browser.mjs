/* global window, document, history, indexedDB */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, webkit } from '@playwright/test';

const origin = 'http://127.0.0.1';
const park = '<!doctype html><script src="/store.js"></script>';
const app =
  park +
  `<div id="preview"></div><div id="body"></div>
  <script src="/policy.js"></script><script src="/page.js"></script>`;
const tabControls = {
  visible: { visibility: true },
  visibleThenFocus: { visibility: true, focus: true },
  focus: { focus: true },
};

export async function browser(name, folder) {
  const engine = { chromium, webkit }[name];
  const assets = new Map();
  for (const file of ['store.js', 'policy.js', 'page.js']) {
    assets.set(origin + '/' + file, await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  let context, page, command;
  async function start() {
    context = await engine.launchPersistentContext(folder, {
      headless: true,
      // The headless shell discards the document on navigation. Use full Chromium.
      ...(name === 'chromium' && {
        channel: 'chromium',
        ignoreDefaultArgs: ['--disable-back-forward-cache'],
      }),
      serviceWorkers: 'block',
    });
    await context.route('**/*', (route) => {
      const url = route.request().url();
      if (url === origin + '/clock') return route.fulfill({ json: command });
      if (assets.has(url)) {
        return route.fulfill({ contentType: 'text/javascript', body: assets.get(url) });
      }
      if (url === origin + '/app' || url === origin + '/park') {
        return route.fulfill({ contentType: 'text/html', body: url.endsWith('/app') ? app : park });
      }
      return route.abort();
    });
    page = context.pages()[0] ?? (await context.newPage());
    page.setDefaultTimeout(20000);
    await page.goto(origin + '/park');
  }
  return {
    inspect: () => page.evaluate(async () => (await window.store()).records),
    restore: (records) => page.evaluate((r) => window.store(() => ({ records: r })), records),
    clear: () =>
      page.evaluate(
        () =>
          new Promise((resolve, reject) => {
            sessionStorage.clear();
            localStorage.clear();
            const request = indexedDB.deleteDatabase('synthetic-expiry');
            request.onsuccess = () => resolve();
            request.onerror = () => reject(request.error);
          }),
      ),
    async run(input, mode, whileAway) {
      const tab = tabControls[mode];
      if (mode === 'restart') {
        await context?.close();
        await start();
        if (!command) console.log(name, context.browser().version(), 'persistent profile');
        await whileAway();
        command = input;
        await page.goto(origin + '/app');
      } else if (mode === 'wake') {
        await page.goto(origin + '/park');
        command = input;
        await whileAway();
        await page.evaluate(() => history.back());
        await page.waitForURL(origin + '/app', { waitUntil: 'commit' });
      } else if (tab) {
        // Synthetic callbacks in a running document. No navigation, pageshow
        // or direct pulse. Restore the browser's properties before returning.
        await page.evaluate(({ focus, visibility }) => {
          if (focus) {
            Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => false });
            window.dispatchEvent(new Event('blur'));
          }
          if (visibility) {
            Object.defineProperties(document, {
              hidden: { configurable: true, value: true },
              visibilityState: { configurable: true, value: 'hidden' },
            });
            document.dispatchEvent(new Event('visibilitychange'));
          }
        }, tab);
        await whileAway();
        command = input;
        await page.evaluate(({ focus, visibility }) => {
          if (visibility) {
            delete document.hidden;
            delete document.visibilityState;
            document.dispatchEvent(new Event('visibilitychange'));
          }
          if (focus) {
            delete document.hasFocus;
            window.dispatchEvent(new Event('focus'));
          }
        }, tab);
      } else if (mode === 'pause') {
        const dialog = page.waitForEvent('dialog');
        const result = page.evaluate(() => window.pause());
        const sheet = await dialog;
        try {
          command = input;
          await delay(250);
        } finally {
          await sheet.accept();
        }
        await result;
      } else {
        command = input;
        await page.evaluate(() => window.pulse());
      }
      await page.waitForFunction((seq) => window.report?.seq === seq, input.seq);
      const result = await page.evaluate(() => ({
        ...window.report,
        body: document.querySelector('#body').textContent,
        preview: document.querySelector('#preview').textContent,
      }));
      if (mode) assert.equal(result.firstBlank, true);
      if (tab) {
        assert.equal(result.activation.signal, tab.focus ? 'focus' : 'visibilitychange');
        assert.equal(result.activation.trusted, false);
        if (tab.visibility) {
          assert.deepEqual(result.signals.slice(-2), [
            ['hidden', false, true],
            ['visible', false, true],
          ]);
        }
      }
      if (mode === 'wake') {
        assert.deepEqual(result.parked, { seq: input.seq - 1, trusted: true, blank: true });
        assert.equal(result.activation.signal, 'pageshow');
        assert.equal(result.activation.trusted, true);
        if (name === 'chromium') {
          assert.equal(result.activation.persisted, true);
          for (const signal of ['hidden', 'freeze', 'resume', 'visible']) {
            assert.deepEqual(
              result.signals.find(([s]) => s === signal),
              [signal, true, true],
            );
          }
        }
        console.log('Trusted pagehide/pageshow, restored from cache:', result.activation.persisted);
      }
      if (mode === 'pause') {
        assert.ok(result.activation.before > 0);
        assert.equal(result.activation.ticks, result.activation.before);
      }
      return result;
    },
    close: () => context?.close(),
  };
}
