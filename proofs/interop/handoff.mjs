// A loopback replacement for manually carrying a fixed set of SDK artifacts between
// two disposable test installations. No arbitrary file paths or message database.
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { once } from 'node:events';

const files = new Map([
  ['', 'text/html'],
  ['stage.js', 'text/javascript'],
  ['store.js', 'text/javascript'],
  ['exchange.js', 'text/javascript'],
  ['wire/corecrypto.js', 'text/javascript'],
  ['wire/worker.js', 'text/javascript'],
  ['wire/core_crypto_ffi.wasm', 'application/wasm'],
]);
const outputs = ['web-0', 'web-1', 'welcome', 'retry'];
const inputs = new Map([
  ['send', ['key-package']],
  ['receive', ['ios-0', 'ios-1']],
  ['replay', ['ios-0']],
]);

export async function handoff(assets, folder) {
  const prefix = '/' + randomUUID() + '/';
  let current;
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
        const pending = current;
        if (!pending?.unread.has(file)) return deny();
        const bytes = await readFile(join(folder, file));
        if (!bytes.length || current !== pending) return deny();
        pending.unread.delete(file);
        return response.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(bytes);
      }
      const pending = current;
      if (
        !pending ||
        request.method !== 'POST' ||
        request.headers.origin !== origin ||
        request.headers['content-type'] !== 'application/octet-stream'
      )
        return deny();

      if (file === pending.step + '-ok' || file === pending.step + '-failed') {
        response.writeHead(204).end();
        current = null;
        if (file.endsWith('-ok') && !pending.remaining.size && !pending.unread.size)
          pending.resolve();
        else pending.reject(Error('Browser failed at ' + pending.step));
        return;
      }
      const retry = file === 'web-0' && !pending.remaining.has(file);
      const expected = retry ? 'retry' : file;
      if (file === 'retry' || !pending.remaining.has(expected)) return deny();
      const chunks = [];
      let length = 0;
      for await (const chunk of request) {
        length += chunk.length;
        if (length > 65536) return deny();
        chunks.push(chunk);
      }
      if (!length || pending !== current) return deny();
      const packet = Buffer.concat(chunks);
      const destination = join(folder, file);
      if (retry) {
        if (!(await readFile(destination)).equals(packet)) return deny();
      } else {
        await writeFile(destination, packet, { flag: 'wx' });
      }
      pending.remaining.delete(expected);
      response.writeHead(204).end();
    } catch {
      response.writeHead(500).end();
      current?.reject(Error('Artifact handoff failed'));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const host = '127.0.0.1:' + server.address().port;
  const origin = 'http://' + host;
  return {
    origin,
    async step(step, navigate) {
      const result = Promise.withResolvers();
      current = {
        ...result,
        step,
        unread: new Set(inputs.get(step)),
        remaining: new Set(step === 'send' ? outputs : []),
      };
      const timer = setTimeout(() => result.reject(Error('Browser timed out at ' + step)), 30000);
      try {
        await Promise.all([result.promise, navigate(origin + prefix + '?step=' + step)]);
      } finally {
        clearTimeout(timer);
        current = null;
      }
    },
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}
