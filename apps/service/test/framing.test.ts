import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { serveStatic } from '../src/http.ts';
import { harness } from './harness.ts';

function assertNotFramable(response: Response) {
  assert.equal(response.headers.get('x-frame-options'), 'DENY', response.url);
  assert.equal(
    response.headers.get('content-security-policy'),
    "frame-ancestors 'none'",
    response.url,
  );
}

test('the development pages and a missing export refuse to be framed', async (t) => {
  const h = await harness(t);
  for (const path of ['/', '/dev/mail']) {
    const page = await fetch(h.base + path);
    assertNotFramable(page);
    await page.arrayBuffer();
  }
});

test('the exported app refuses to be framed', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cryptochat-frame-'));
  writeFileSync(join(root, 'index.html'), '<!doctype html><title>Synthetic</title>');
  writeFileSync(join(root, 'app.js'), 'void 0;');
  const server = createServer((request, response) =>
    serveStatic(root, new URL(request.url ?? '/', 'http://127.0.0.1').pathname, response),
  );
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => {
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const path of ['/', '/chat/some-route', '/app.js']) {
    const page = await fetch(base + path);
    assert.equal(page.status, 200);
    assertNotFramable(page);
    await page.arrayBuffer();
  }
});
