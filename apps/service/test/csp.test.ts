import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { serveStatic } from '../src/http.ts';
import { harness } from './harness.ts';

const directives = (header: string | null) =>
  new Map(
    (header ?? '')
      .split(';')
      .map((part) => part.trim().split(/\s+/))
      .filter((words) => words[0])
      .map(([name, ...values]) => [name!, values]),
  );

test('the exported app gets a policy that allows no inline or foreign script', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cryptochat-csp-'));
  writeFileSync(join(root, 'index.html'), '<!doctype html><title>Synthetic</title>');
  writeFileSync(join(root, 'entry.js'), 'void 0;');
  const server = createServer((request, response) =>
    serveStatic(root, new URL(request.url ?? '/', 'http://127.0.0.1').pathname, response),
  );
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => {
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const path of ['/', '/chat/route', '/entry.js']) {
    const response = await fetch(base + path);
    await response.arrayBuffer();
    const policy = directives(response.headers.get('content-security-policy'));
    assert.deepEqual(policy.get('script-src'), ["'self'", "'wasm-unsafe-eval'"], path);
    assert.deepEqual(policy.get('default-src'), ["'self'"]);
    assert.deepEqual(policy.get('connect-src'), ["'self'"]);
    assert.deepEqual(policy.get('object-src'), ["'none'"]);
    assert.deepEqual(policy.get('base-uri'), ["'none'"]);
    assert.deepEqual(policy.get('frame-ancestors'), ["'none'"]);
    // Inline styles only: React Native Web writes its styles at run time.
    assert.deepEqual(policy.get('style-src'), ["'self'", "'unsafe-inline'"]);
  }
});

test('the development pages and the missing-export page allow no script at all', async (t) => {
  const h = await harness(t);
  for (const path of ['/', '/dev/mail']) {
    const response = await fetch(h.base + path);
    await response.arrayBuffer();
    const policy = directives(response.headers.get('content-security-policy'));
    assert.deepEqual(policy.get('default-src'), ["'none'"], path);
    assert.equal(policy.get('script-src'), undefined);
    assert.deepEqual(policy.get('frame-ancestors'), ["'none'"]);
  }
});
