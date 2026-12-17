import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import * as accounts from './accounts.ts';
import type { Caller } from './accounts.ts';
import { systemClock, type Clock } from './clock.ts';
import {
  defaultRateLimits,
  Limiter,
  loadSecret,
  MailSink,
  Waiters,
  type Context,
  type RateLimits,
} from './context.ts';
import { connect, migrate, type Db } from './db.ts';
import {
  ApiFailure,
  cors,
  fail,
  readJson,
  refuseFraming,
  send,
  serveStatic,
  type Reply,
} from './http.ts';
import { mailPage } from './mail.ts';
import { routes as appRoutes } from './routes.ts';
import { stateHeader } from '@cryptochat/contracts/live';

export type ServiceOptions = {
  /** Directory of the PostgreSQL Unix socket. */
  databaseHost: string;
  database?: string;
  databaseUser?: string;
  port?: number;
  /** Enables the development mail sink at `/dev/mail`. */
  mailSink?: boolean;
  /** Enables `POST /dev/clock` to shift the service clock. */
  adjustableClock?: boolean;
  clock?: Clock;
  rateLimits?: Partial<RateLimits>;
  /** Directory of the live web export. */
  webRoot?: string;
  /** Interval of the background sweep in milliseconds. 0 disables it. */
  sweepMs?: number;
};

export type Service = {
  url: string;
  port: number;
  context: Context;
  close(): Promise<void>;
};

export type Request = {
  method: string;
  params: string[];
  query: URLSearchParams;
  body: unknown;
  caller: Caller;
  client: string;
  signal: AbortSignal;
};

export type Route = {
  method: string;
  pattern: RegExp;
  /** Calls without a session. */
  open?: boolean;
  handle(context: Context, request: Request): Promise<Reply>;
};

/** Open sockets per service. Each open page holds about one for its long poll. */
export const maxConnections = 256;

const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export async function startService(options: ServiceOptions): Promise<Service> {
  const db: Db = connect(options.databaseHost, options.database, options.databaseUser);
  await migrate(db);
  const clock = options.clock ?? systemClock();
  const context: Context = {
    db,
    clock,
    secret: await loadSecret(db),
    mail: options.mailSink ? new MailSink() : null,
    limiter: new Limiter({ ...defaultRateLimits, ...options.rateLimits }, clock),
    waiters: new Waiters(),
  };
  const webRoot = resolve(
    options.webRoot ?? new URL('../../client/dist/live', import.meta.url).pathname,
  );
  const routes = appRoutes();
  const closing = new AbortController();

  async function handleApi(
    request: IncomingMessage,
    response: ServerResponse,
    path: string,
    url: URL,
  ) {
    const method = request.method ?? 'GET';
    let matched: { route: Route; params: string[] } | null = null;
    let pathMatched = false;
    for (const route of routes) {
      const match = route.pattern.exec(path);
      if (!match) continue;
      pathMatched = true;
      if (route.method !== method) continue;
      let params: string[];
      try {
        params = match.slice(1).map((part) => decodeURIComponent(part));
      } catch {
        throw fail('invalid_request', 'The path is not valid.');
      }
      matched = { route, params };
      break;
    }
    if (!matched) {
      throw pathMatched
        ? new ApiFailure('invalid_request', 'Method not allowed.')
        : fail('not_found', 'No such endpoint.');
    }
    const { route, params } = matched;
    const caller = route.open
      ? (undefined as unknown as Caller)
      : await accounts.authenticate(context, request.headers.authorization);
    if (!route.open) await accounts.checkState(context, caller, request.headers[stateHeader]);
    const body = method === 'GET' ? {} : await readJson(request);
    const aborted = new AbortController();
    const abort = () => aborted.abort();
    response.on('close', abort);
    closing.signal.addEventListener('abort', abort, { once: true });
    let result: Reply;
    try {
      result = await route.handle(context, {
        method,
        params,
        query: url.searchParams,
        body,
        caller,
        client: request.socket.remoteAddress ?? 'unknown',
        signal: aborted.signal,
      });
    } finally {
      // The shutdown signal lives as long as the service. A listener left on it would keep every
      // finished request's controller in memory.
      closing.signal.removeEventListener('abort', abort);
    }
    if (!response.headersSent && !response.destroyed) send(response, result.status, result.body);
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    // A page whose own name resolves to 127.0.0.1 would otherwise count as same-origin and could
    // read the mail page and the API. Only the loopback names of this port are served.
    if (!hosts.has(request.headers.host ?? '')) {
      send(response, 421, {
        error: { code: 'invalid_request', message: 'Use 127.0.0.1 or localhost.' },
      });
      return;
    }
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname;
    const api = path === '/api' || path.startsWith('/api/');
    // Only the API answers the development origins. The mail page and the clock never do, so no
    // other page on those origins can read sign-in codes or move the clock.
    if (api) cors(request, response);
    if (request.method === 'OPTIONS') {
      response.writeHead(204, { 'Cache-Control': 'no-store' });
      response.end();
      return;
    }
    if (api) {
      try {
        await handleApi(request, response, path.slice(4) || '/', url);
      } catch (error) {
        if (error instanceof ApiFailure) {
          // Do not read on through a body that was refused for its size.
          if (error.code === 'too_large') response.shouldKeepAlive = false;
          if (!response.headersSent && !response.destroyed)
            send(response, error.status, error.body());
          return;
        }
        console.error('Request failed:', (error as Error)?.message ?? error);
        if (!response.headersSent && !response.destroyed) {
          send(response, 500, { error: { code: 'invalid_request', message: 'Internal error.' } });
        }
      }
      return;
    }
    if (path.startsWith('/dev/')) {
      if (!loopback.has(request.socket.remoteAddress ?? '')) {
        send(response, 404, fail('not_found', 'Not found.').body());
        return;
      }
      if (context.mail && request.method === 'GET' && path === '/dev/mail.json') {
        send(response, 200, { messages: context.mail.messages });
        return;
      }
      if (context.mail && request.method === 'GET' && path === '/dev/mail') {
        refuseFraming(response);
        response.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        response.end(mailPage(context.mail.messages));
        return;
      }
      if (options.adjustableClock && path === '/dev/clock') {
        if (request.method === 'POST') {
          const body = (await readJson(request).catch(() => ({}))) as {
            offset?: unknown;
            advance?: unknown;
          };
          if (typeof body.offset === 'number') clock.offset = Math.trunc(body.offset);
          if (typeof body.advance === 'number') clock.offset += Math.trunc(body.advance);
        }
        send(response, 200, { offset: clock.offset, now: clock.now() });
        return;
      }
      send(response, 404, fail('not_found', 'Not found.').body());
      return;
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      send(response, 404, fail('not_found', 'Not found.').body());
      return;
    }
    serveStatic(webRoot, path, response);
  }

  const inflight = new Set<Promise<void>>();
  const server: Server = createServer((request, response) => {
    const work = handle(request, response).catch((error) => {
      console.error('Request failed:', (error as Error)?.message ?? error);
      if (!response.headersSent)
        send(response, 500, { error: { code: 'invalid_request', message: 'Internal error.' } });
    });
    inflight.add(work);
    void work.finally(() => inflight.delete(work));
  });
  server.keepAliveTimeout = 30_000;
  // Bounds slow or idle clients. Long polls are responses, so the request limits do not cut them.
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.maxConnections = maxConnections;
  await new Promise<void>((done, failed) => {
    server.once('error', failed);
    server.listen(options.port ?? 0, '127.0.0.1', () => done());
  });
  const port = (server.address() as AddressInfo).port;
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);

  const sweepMs = options.sweepMs ?? 30_000;
  const sweeps = sweepMs > 0 ? setInterval(() => void sweepSafely(context), sweepMs) : null;

  let shutdown: Promise<void> | undefined;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    context,
    close() {
      shutdown ??= stop();
      return shutdown;
    },
  };

  async function stop() {
    if (sweeps) clearInterval(sweeps);
    closing.abort();
    const closed = new Promise<void>((done) => server.close(() => done()));
    server.closeIdleConnections();
    // Open pages keep reusing their keep-alive connections, which would hold `close` open for as
    // long as they poll. Give replies in flight a moment, then cut what remains.
    const cut = setTimeout(() => server.closeAllConnections(), 1000);
    await closed;
    clearTimeout(cut);
    // Handlers of cut connections may still be finishing database work.
    await Promise.allSettled([...inflight]);
    await db.end();
  }
}

async function sweepSafely(context: Context) {
  try {
    const { sweep } = await import('./messages.ts');
    await sweep(context);
    const { purgeReports } = await import('./contacts.ts');
    await purgeReports(context);
    const { purgeUsernameHolds } = await import('./accounts.ts');
    await purgeUsernameHolds(context);
  } catch (error) {
    console.error('Sweep failed:', (error as Error)?.message ?? error);
  }
}
