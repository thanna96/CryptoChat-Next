// Only the staged browser modules and each experiment's fixed artifacts are reachable.
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';

const files = new Map([
  ['', 'text/html'],
  ['stage.js', 'text/javascript'],
  ['store.js', 'text/javascript'],
  ['exchange.js', 'text/javascript'],
  ['wire/corecrypto.js', 'text/javascript'],
  ['wire/worker.js', 'text/javascript'],
  ['wire/core_crypto_ffi.wasm', 'application/wasm'],
]);

export async function readPacket(request) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > 65536) return null;
    chunks.push(chunk);
  }
  return length ? Buffer.concat(chunks) : null;
}

export async function loopback(assets, handle, onError) {
  const prefix = '/' + randomUUID() + '/';
  const server = createServer(async (request, response) => {
    const deny = () => response.writeHead(403).end();
    try {
      if (request.headers.host !== host || !request.url.startsWith(prefix)) return deny();
      const file = request.url.slice(prefix.length).split('?')[0];
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; frame-ancestors 'none'; object-src 'none'",
      );
      if (request.method === 'GET') {
        const asset = files.get(file);
        if (asset) {
          const content = await readFile(join(assets, file || 'index.html'));
          return response.writeHead(200, { 'Content-Type': asset }).end(content);
        }
      } else if (
        request.method !== 'POST' ||
        request.headers.origin !== origin ||
        request.headers['content-type'] !== 'application/octet-stream'
      ) {
        return deny();
      }
      await handle({ request, response, file, deny });
    } catch {
      response.writeHead(500).end();
      onError(Error('Artifact handoff failed'));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const host = '127.0.0.1:' + server.address().port;
  const origin = 'http://' + host;
  return {
    origin,
    url: origin + prefix,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}
