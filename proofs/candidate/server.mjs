// Loopback server for the single-candidate proof. It serves a fixed list of staged files under a
// random path and answers JSON relay calls from the two synthetic profiles. Nothing else.
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { handle } from './delivery.mjs';

// Published path -> staged file and type. The withProfile helper imports './stage.js'.
export const files = new Map([
  ['', ['candidate/index.html', 'text/html']],
  ['stage.js', ['candidate/device.js', 'text/javascript']],
  ['megolm.mjs', ['candidate/megolm.mjs', 'text/javascript']],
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

export async function serve(root, delivery, { limit = 1 << 20 } = {}) {
  const prefix = '/' + randomUUID() + '/';
  const failures = [];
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
      if (request.method === 'GET' && files.has(path)) {
        const [file, type] = files.get(path);
        const content = await readFile(join(root, file));
        return response
          .writeHead(200, { 'Content-Type': type, 'Content-Length': content.length })
          .end(content);
      }
      if (
        request.method !== 'POST' ||
        path !== 'relay' ||
        request.headers.origin !== origin ||
        request.headers['content-type'] !== 'application/json'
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
      const call = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      let result;
      try {
        result = handle(delivery, call);
      } catch (error) {
        failures.push(call.op + ': ' + error.message);
        return response
          .writeHead(409, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ error: error.message }));
      }
      return response
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify(result ?? {}));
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
    failures,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}
