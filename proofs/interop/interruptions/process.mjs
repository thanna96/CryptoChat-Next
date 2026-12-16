import assert from 'node:assert/strict';
import { tracingChannel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { launchProfile } from '../profile.mjs';

// launchPersistentContext has no process handle. Observe just this launch in Node,
// matching both a new process group and the exact path of our disposable profile.
export async function withProfile(engine, directory, url, run) {
  const children = [];
  const channel = tracingChannel('child_process.spawn');
  const observer = {
    start({ process: child, options }) {
      if (options.detached && options.args.includes('--user-data-dir=' + directory))
        children.push(child);
    },
  };
  let context;
  channel.subscribe(observer);
  try {
    context = await launchProfile(engine, directory);
  } finally {
    channel.unsubscribe(observer);
  }
  const [child] = children;
  async function kill() {
    assert.equal(children.length, 1);
    assert.ok(child.pid > 1 && child.exitCode === null && child.signalCode === null);
    const stopped = once(child, 'exit', { signal: AbortSignal.timeout(30000) });
    const closed = context.waitForEvent('close');
    process.kill(-child.pid, 'SIGKILL');
    const [status] = await Promise.all([stopped, closed]);
    assert.deepEqual(status, [null, 'SIGKILL']);
  }

  async function newTab() {
    const page = await context.newPage();
    await page.goto(url);
    const call = (...args) =>
      page.evaluate(async ([name, ...values]) => {
        const probe = await import('./stage.js');
        return probe[name](...values);
      }, args);
    return {
      call,
      kill,
      newTab,
      version: context.browser().version(),
      close: () => page.close(),
      offline: (value) => context.setOffline(value),
      async interrupt(point, ...action) {
        await Promise.race([
          call(...action).then(() => {
            throw Error('Missed ' + point);
          }),
          page.waitForFunction((label) => globalThis.document.title === label, 'paused-' + point),
        ]);
        await kill();
      },
    };
  }

  let timer;
  try {
    await context.route('**/*', (route) =>
      route.request().url().startsWith(url) ? route.continue() : route.abort(),
    );
    const tab = await newTab();
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('Browser proof step timed out')), 60000);
    });
    return await Promise.race([run(tab), timeout]);
  } finally {
    clearTimeout(timer);
    if (child?.signalCode !== 'SIGKILL') await context.close();
  }
}
