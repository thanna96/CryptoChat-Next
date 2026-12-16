// One in-memory slot per synthetic SDK output. Never release a membership artifact.
import { EventEmitter, once } from 'node:events';
import { loopback, readPacket } from '../loopback.mjs';

export async function delivery(assets) {
  const packets = new Map();
  const attempts = [];
  const events = new EventEmitter();
  let failure;
  async function transfer({ request, response, file, deny }) {
    if (!['first', 'next', 'reply', 'commit'].includes(file)) return deny();
    if (request.method === 'GET') {
      if (file === 'commit' || !packets.has(file)) return deny();
      return response
        .writeHead(200, { 'Content-Type': 'application/octet-stream' })
        .end(packets.get(file));
    }
    attempts.push(file);
    const bytes = await readPacket(request);
    if (!bytes) return deny();
    if (packets.has(file)) {
      if (!packets.get(file).equals(bytes)) return deny();
    } else {
      packets.set(file, bytes);
      // Withhold the HTTP reply until the driver kills the submitting process.
      // Simply dropping a reused connection can cause an automatic browser retry.
      if (file === 'first') {
        response.once('close', () => {
          if (response.headersSent) failure = Error('First submission received a response');
          events.emit('disconnected');
        });
        return events.emit('accepted');
      }
    }
    response.writeHead(204).end();
  }
  const server = await loopback(assets, transfer, (error) => {
    failure = error;
  });
  return {
    ...server,
    firstAccepted: () => once(events, 'accepted', { signal: AbortSignal.timeout(30000) }),
    disconnected: () => once(events, 'disconnected', { signal: AbortSignal.timeout(30000) }),
    contains: (bytes) => [...packets.values()].some((packet) => packet.includes(bytes)),
    state() {
      if (failure) throw failure;
      return { attempts: [...attempts], accepted: [...packets.keys()] };
    },
  };
}
