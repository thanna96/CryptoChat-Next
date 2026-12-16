// Loopback server for the staged SDK files and one JSON result. Fixed file list, random path.
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';

const files = new Map([
  ['', ['verification/index.html', 'text/html']],
  ['page.mjs', ['verification/page.mjs', 'text/javascript']],
  ['scenarios.mjs', ['verification/scenarios.mjs', 'text/javascript']],
  ['same-account.mjs', ['verification/same-account.mjs', 'text/javascript']],
  ['relay.mjs', ['verification/relay.mjs', 'text/javascript']],
  ['outbox.mjs', ['verification/outbox.mjs', 'text/javascript']],
  ['matrix/index.mjs', ['matrix/index.mjs', 'text/javascript']],
  [
    'matrix/pkg/matrix_sdk_crypto_wasm_bg.js',
    ['matrix/pkg/matrix_sdk_crypto_wasm_bg.js', 'text/javascript'],
  ],
  [
    'matrix/pkg/matrix_sdk_crypto_wasm_bg.wasm',
    ['matrix/pkg/matrix_sdk_crypto_wasm_bg.wasm', 'application/wasm'],
  ],
]);

export async function serve(root, { limit = 1 << 20 } = {}) {
  const prefix = '/' + randomUUID() + '/';
  let deliver;
  const ready = Promise.withResolvers();
  let progress = 'no page request';
  const result = new Promise((resolve) => (deliver = resolve));
  let host, origin;
  const server = createServer(async (request, response) => {
    const deny = (status = 403) => response.writeHead(status).end();
    try {
      if (request.headers.host !== host || !request.url.startsWith(prefix)) return deny();
      const path = request.url.slice(prefix.length).split('?')[0];
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; frame-ancestors 'none'; object-src 'none'",
      );
      // A fresh simulator can load the first document without running any scripts.
      // Confirm a separate readiness page can load a script before starting the proof.
      if (request.method === 'GET' && path === 'ready') {
        progress = 'served readiness page';
        return response
          .writeHead(200, { 'Content-Type': 'text/html' })
          .end('<!doctype html><title>Local check</title><script src="./ready.js"></script>');
      }
      if (request.method === 'GET' && path === 'ready.js') {
        progress = 'requested readiness script';
        ready.resolve(true);
        return response.writeHead(200, { 'Content-Type': 'text/javascript' }).end('');
      }
      if (request.method === 'GET' && files.has(path)) {
        const [file, type] = files.get(path);
        const content = await readFile(join(root, file));
        progress = 'served ' + file;
        return response
          .writeHead(200, { 'Content-Type': type, 'Content-Length': content.length })
          .end(content);
      }
      if (
        request.method !== 'POST' ||
        path !== 'result' ||
        request.headers.origin !== origin ||
        request.headers['content-type'] !== 'application/json' ||
        !deliver
      ) {
        return deny();
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > limit) return deny(413);
        chunks.push(chunk);
      }
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      progress = 'received result';
      deliver(payload);
      deliver = null;
      return response.writeHead(204).end();
    } catch {
      if (!response.headersSent) deny(500);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  host = '127.0.0.1:' + server.address().port;
  origin = 'http://' + host;
  return {
    origin,
    url: origin + prefix,
    result,
    ready: ready.promise,
    progress: () => progress,
    close: () => server.close(),
  };
}
