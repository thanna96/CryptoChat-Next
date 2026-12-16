// A loopback replacement for manually carrying a fixed set of SDK artifacts between
// two disposable test installations. No arbitrary file paths or message database.
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loopback, readPacket } from './loopback.mjs';

const outputs = ['web-0', 'web-1', 'welcome', 'retry'];
const inputs = new Map([
  ['send', ['key-package']],
  ['receive', ['ios-0', 'ios-1']],
  ['replay', ['ios-0']],
]);

export async function handoff(assets, folder) {
  let current;
  async function transfer({ request, response, file, deny }) {
    const pending = current;
    if (!pending) return deny();
    if (request.method === 'GET') {
      if (!pending.unread.has(file)) return deny();
      const bytes = await readFile(join(folder, file));
      if (!bytes.length || current !== pending) return deny();
      pending.unread.delete(file);
      return response.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(bytes);
    }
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
    const packet = await readPacket(request);
    if (!packet || pending !== current) return deny();
    const destination = join(folder, file);
    if (retry) {
      if (!(await readFile(destination)).equals(packet)) return deny();
    } else {
      await writeFile(destination, packet, { flag: 'wx' });
    }
    pending.remaining.delete(expected);
    response.writeHead(204).end();
  }
  const server = await loopback(assets, transfer, (error) => current?.reject(error));
  return {
    origin: server.origin,
    close: server.close,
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
        await Promise.all([result.promise, navigate(server.url + '?step=' + step)]);
      } finally {
        clearTimeout(timer);
        current = null;
      }
    },
  };
}
