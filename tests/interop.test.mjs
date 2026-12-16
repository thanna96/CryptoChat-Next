import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { handoff } from '../proofs/interop/handoff.mjs';
import { delivery } from '../proofs/interop/interruptions/delivery.mjs';

async function setup(t, fixture = handoff) {
  const folder = await mkdtemp(join(tmpdir(), 'handoff-'));
  const bridge = await fixture(folder, folder);
  t.after(async () => {
    bridge.close();
    await rm(folder, { recursive: true, force: true });
  });
  const submit = async (page, file, bytes, signal) => {
    const response = await fetch(new URL(file, page), {
      method: 'POST',
      headers: { origin: bridge.origin, 'content-type': 'application/octet-stream' },
      body: Uint8Array.from(bytes),
      signal,
    });
    await response.arrayBuffer();
    return response.status;
  };
  return { bridge, submit, folder };
}

test('a lost response leaves one immutable packet available for exact retry', async (t) => {
  const { bridge, submit } = await setup(t, delivery);
  const controller = new AbortController();
  const stored = bridge.firstAccepted();
  const pending = submit(bridge.url, 'first', [2, 3], controller.signal);
  await Promise.race([stored, pending.then(() => assert.fail('Unexpected acknowledgement'))]);
  const disconnected = bridge.disconnected();
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await disconnected;
  assert.equal(await submit(bridge.url, 'first', [2, 4]), 403);
  assert.equal(await submit(bridge.url, 'first', [2, 3]), 204);
  assert.deepEqual(bridge.state(), { attempts: ['first', 'first', 'first'], accepted: ['first'] });
  const packet = await fetch(new URL('first', bridge.url));
  assert.deepEqual(await packet.bytes(), Uint8Array.of(2, 3));
  assert.equal(bridge.contains(Buffer.of(2, 3)), true);
  assert.equal(bridge.contains(Buffer.of(2, 4)), false);
});

test('an accepted membership commit cannot be retrieved or replaced through the fixture', async (t) => {
  const { bridge, submit } = await setup(t, delivery);
  assert.equal(await submit(bridge.url, 'commit', [4]), 204);
  assert.equal(await submit(bridge.url, 'commit', [5]), 403);
  assert.equal(await submit(bridge.url, 'welcome', [6]), 403);
  for (const file of ['commit', 'welcome', 'next']) {
    assert.equal((await fetch(new URL(file, bridge.url))).status, 403);
  }
  assert.deepEqual(bridge.state(), { attempts: ['commit', 'commit'], accepted: ['commit'] });
});

test('the interruption fixture checks origin, route, type and packet size before storage', async (t) => {
  const { bridge, submit } = await setup(t, delivery);
  const url = new URL('reply', bridge.url);
  for (const headers of [
    { origin: 'http://example.invalid', 'content-type': 'application/octet-stream' },
    { origin: bridge.origin, 'content-type': 'text/plain' },
  ]) {
    assert.equal((await fetch(url, { method: 'POST', headers, body: 'x' })).status, 403);
  }
  assert.equal(await submit(bridge.origin, 'reply', [1]), 403);
  assert.equal(await submit(bridge.url, 'reply', []), 403);
  assert.equal(await submit(bridge.url, 'reply', new Uint8Array(65537)), 403);
  assert.deepEqual(bridge.state(), { attempts: ['reply', 'reply'], accepted: [] });
  assert.equal(await submit(bridge.url, 'reply', new Uint8Array(65536)), 204);
});

test('the local exchange accepts one identical retry and never overwrites the stored packet', async (t) => {
  const { bridge, submit, folder } = await setup(t);
  await writeFile(join(folder, 'key-package'), 'synthetic');
  await bridge.step('send', async (url) => {
    assert.equal(await (await fetch(new URL('key-package', url))).text(), 'synthetic');
    assert.equal(await submit(url, 'welcome', [1]), 204);
    assert.equal(await submit(url, 'web-0', [2]), 204);
    assert.equal(await submit(url, 'web-0', [3]), 403);
    assert.equal(await submit(url, 'web-0', [2]), 204);
    assert.equal(await submit(url, 'web-1', [4]), 204);
    assert.equal(await submit(url, 'send-ok', []), 204);
  });
  assert.deepEqual((await readdir(folder)).sort(), ['key-package', 'web-0', 'web-1', 'welcome']);
  assert.deepEqual(await readFile(join(folder, 'web-0')), Buffer.from([2]));
});

test('an incomplete handoff or a failed browser step cannot pass the exchange', async (t) => {
  const { bridge, submit, folder } = await setup(t);
  await writeFile(join(folder, 'key-package'), 'synthetic');
  await assert.rejects(
    bridge.step('send', async (url) => {
      await (await fetch(new URL('key-package', url))).arrayBuffer();
      await submit(url, 'welcome', [1]);
      await submit(url, 'web-0', [2]);
      await submit(url, 'web-1', [3]);
      await submit(url, 'send-ok', []);
    }),
    /Browser failed at send/,
  );
  await assert.rejects(
    bridge.step('receive', (url) => submit(url, 'receive-failed', [])),
    /Browser failed at receive/,
  );
});

test('receive and replay require all expected packet reads in that step', async (t) => {
  const { bridge, submit, folder } = await setup(t);
  await writeFile(join(folder, 'ios-0'), 'first');
  await writeFile(join(folder, 'ios-1'), 'second');
  for (const step of ['receive', 'replay']) {
    await assert.rejects(
      bridge.step(step, (url) => submit(url, step + '-ok', [])),
      /Browser failed/,
    );
  }
  await assert.rejects(
    bridge.step('receive', async (url) => {
      await (await fetch(new URL('ios-0', url))).arrayBuffer();
      await submit(url, 'receive-ok', []);
    }),
    /Browser failed at receive/,
  );
  await bridge.step('receive', async (url) => {
    for (const name of ['ios-1', 'ios-0']) {
      await (await fetch(new URL(name, url))).arrayBuffer();
    }
    await submit(url, 'receive-ok', []);
  });
});
