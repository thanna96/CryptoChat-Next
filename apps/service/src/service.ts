import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { isIP, type AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import * as accounts from './accounts.ts';
import type { Caller } from './accounts.ts';
import { systemClock, type Clock } from './clock.ts';
import {
  defaultRateLimits,
  Limiter,
  loadSecret,
  MailSink,
  openSignIn,
  Waiters,
  type Context,
  type RateLimits,
  type SignInPolicy,
} from './context.ts';
import { connect, migrate, type DatabaseTarget, type Db } from './db.ts';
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
import { mailPage, sinkMailer, smtpMailer, type Mailer, type SmtpOptions } from './mail.ts';
import { routes as appRoutes } from './routes.ts';
import { stateHeader } from '@cryptochat/contracts/live';

export type ServiceOptions = {
  /** `local` (the default) serves loopback only. `hosted` serves one public origin behind TLS. */
  deployment?: 'local' | 'hosted';
  /** Hosted only: the origin people use, such as `https://chat.example.invalid`. */
  publicOrigin?: string;
  /** Hosted only: proxies in front that append to X-Forwarded-For. 0 trusts no header. */
  proxyHops?: number;
  /**
   * Hosted only, with a proxy: a header in which the proxy puts the client address, such as
   * `do-connecting-ip` or `fly-client-ip`. Used instead of X-Forwarded-For when set.
   */
  clientHeader?: string;
  /** Address to listen on. Loopback only in local mode. Default 127.0.0.1. */
  listenHost?: string;
  /** Directory of the PostgreSQL Unix socket. */
  databaseHost?: string;
  database?: string;
  databaseUser?: string;
  /** Another way to reach the database, such as a TLS connection URL. Wins over `databaseHost`. */
  databaseTarget?: DatabaseTarget;
  port?: number;
  /** Hosted only: sends sign-in codes by SMTP with TLS required. */
  smtp?: SmtpOptions;
  /** Who may receive a sign-in code. Default: anyone locally, nobody in hosted mode. */
  signIn?: { open: boolean; allowlist?: Iterable<string> };
  /** Where failures are logged. Default: standard error. */
  log?: (line: string) => void;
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
const loopbackListen = new Set(['127.0.0.1', '::1', 'localhost']);

/** Connections the hosted rate limiter may hold, apart from the request pool. */
const limiterPoolSize = 3;

/**
 * Refuses any combination that would expose a development surface or a half-configured hosted
 * service. Hosted mode allows no mail sink, adjustable clock or changed rate limits.
 */
export function checkOptions(options: ServiceOptions) {
  const hosted = options.deployment === 'hosted';
  const problems: string[] = [];
  if (hosted) {
    if (!options.publicOrigin) problems.push('a public origin');
    else if (!/^https:\/\/[^/]+$/.test(options.publicOrigin)) problems.push('an https:// origin');
    if (options.proxyHops === undefined || !Number.isSafeInteger(options.proxyHops))
      problems.push('a proxy hop count');
    if (!options.smtp) problems.push('SMTP');
    if (options.mailSink) problems.push('no mail sink');
    if (options.adjustableClock) problems.push('no adjustable clock');
    if (options.rateLimits && Object.keys(options.rateLimits).length)
      problems.push('the default rate limits');
    if (problems.length) throw new Error('Hosted mode needs ' + problems.join(', ') + '.');
  } else {
    if (options.publicOrigin || options.proxyHops || options.smtp || options.clientHeader)
      throw new Error('A public origin, a proxy and SMTP apply to hosted mode only.');
    if (options.listenHost && !loopbackListen.has(options.listenHost))
      throw new Error('The local build listens on loopback only.');
  }
}

/**
 * The client address used for rate limits. Behind `hops` trusted proxies, each appends the
 * address it received from to X-Forwarded-For, so the client is the entry `hops` places from the
 * end. A shorter or malformed header did not pass every proxy and falls back to the socket peer.
 * IPv6 clients are counted by their /64, which one subscriber usually holds whole.
 */
export function clientAddress(
  peer: string,
  forwarded: string | string[] | undefined,
  hops: number,
  fromHeader?: string | string[],
): string {
  let address = peer;
  if (hops > 0 && fromHeader !== undefined) {
    // The proxy sets this header itself, so only one value is trusted: the last.
    const value = (Array.isArray(fromHeader) ? fromHeader.join(',') : fromHeader)
      .split(',')
      .pop()!
      .trim();
    if (isIP(value)) address = value;
  } else if (hops > 0 && forwarded !== undefined) {
    const chain = (Array.isArray(forwarded) ? forwarded.join(',') : forwarded)
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
    const candidate = chain.length >= hops ? chain[chain.length - hops]! : '';
    if (isIP(candidate)) address = candidate;
  }
  return networkOf(address);
}

function networkOf(address: string) {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return mapped[1]!;
  if (isIP(address) !== 6) return address;
  const [head = '', tail = ''] = address.toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = address.includes('::')
    ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right]
    : left;
  return (
    groups
      .slice(0, 4)
      .map((group) => group.replace(/^0+(?=.)/, ''))
      .join(':') + '::/64'
  );
}

export async function startService(options: ServiceOptions): Promise<Service> {
  checkOptions(options);
  const hosted = options.deployment === 'hosted';
  const log = options.log ?? ((line: string) => console.error(line));
  // Hosted logs keep an error's kind and code only. A message can quote input, such as a value
  // PostgreSQL could not parse, and input may be an address, a username or ciphertext.
  const logFailure = (what: string, error: unknown) => {
    const failure = error as { name?: unknown; code?: unknown; message?: unknown } | undefined;
    if (!hosted) {
      log(`${what}: ${(failure?.message as string | undefined) ?? String(error)}`);
      return;
    }
    const name = typeof failure?.name === 'string' ? failure.name : 'Error';
    const code = typeof failure?.code === 'string' ? ' ' + failure.code : '';
    log(`${what}: ${name}${code}`);
  };
  if (!options.databaseTarget && !options.databaseHost) throw new Error('Name the database.');
  const target: DatabaseTarget = options.databaseTarget ?? {
    socket: options.databaseHost!,
    database: options.database,
    user: options.databaseUser,
  };
  const db: Db = connect(target, { log });
  await migrate(db);
  const clock = options.clock ?? systemClock();
  const secret = await loadSecret(db);
  // Hosted limits live in PostgreSQL so a restart or deploy does not reset them. They use their
  // own few connections: a limit checked inside a write must never wait for the pool that write
  // already holds a connection of.
  const limiterDb = hosted ? connect(target, { max: limiterPoolSize, log }) : null;
  const sink = options.mailSink ? new MailSink() : null;
  const mailer: Mailer | null = options.smtp
    ? smtpMailer(options.smtp, log)
    : sink
      ? sinkMailer(sink)
      : null;
  const signIn: SignInPolicy = options.signIn
    ? { open: options.signIn.open, allowlist: new Set(options.signIn.allowlist ?? []) }
    : hosted
      ? { open: false, allowlist: new Set() }
      : openSignIn;
  const context: Context = {
    db,
    clock,
    secret,
    mail: sink,
    mailer,
    signIn,
    limiter: new Limiter(
      { ...defaultRateLimits, ...options.rateLimits },
      clock,
      limiterDb ? { db: limiterDb, secret } : null,
    ),
    waiters: new Waiters(),
    // A stop between a purge and its rewrite leaves the old rows, so the first sweep always runs one.
    purged: { pending: true, rewrittenAt: 0 },
    logFailure,
  };
  const publicHost = hosted ? new URL(options.publicOrigin!).host.toLowerCase() : '';
  const proxyHops = hosted ? options.proxyHops! : 0;
  const clientHeader = hosted && proxyHops > 0 ? options.clientHeader?.toLowerCase() : undefined;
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
        client: hosted
          ? clientAddress(
              request.socket.remoteAddress ?? 'unknown',
              request.headers['x-forwarded-for'],
              proxyHops,
              clientHeader ? (request.headers[clientHeader] ?? '') : undefined,
            )
          : (request.socket.remoteAddress ?? 'unknown'),
        signal: aborted.signal,
      });
    } finally {
      // The shutdown signal lives as long as the service. A listener left on it would keep every
      // finished request's controller in memory.
      closing.signal.removeEventListener('abort', abort);
    }
    if (!response.headersSent && !response.destroyed) send(response, result.status, result.body);
  }

  async function handleHosted(request: IncomingMessage, response: ServerResponse) {
    const url = new URL(request.url ?? '/', 'http://service.invalid');
    // The platform's health check may use any host name and plain HTTP. The answer holds nothing.
    if (url.pathname === '/api/health' && request.method === 'GET') {
      await handleApi(request, response, '/health', url).catch(() => {
        if (!response.headersSent) send(response, 503, { ok: false });
      });
      return;
    }
    // Only the public name is served, which stops DNS rebinding and requests for other names.
    if ((request.headers.host ?? '').toLowerCase() !== publicHost) {
      send(response, 421, { error: { code: 'invalid_request', message: 'Unknown host.' } });
      return;
    }
    // TLS ends at the proxy, which redirects plain HTTP itself on every platform considered. A
    // proxy that still forwards a request it reports as plain HTTP gets a redirect to the HTTPS
    // origin. A missing report is served, so a platform that omits the header cannot loop.
    // Nothing here builds a URL from request data: the configured origin is the only scheme.
    if (proxyHops > 0) {
      const reported = String(request.headers['x-forwarded-proto'] ?? '')
        .split(',')
        .pop()!
        .trim()
        .toLowerCase();
      if (reported === 'http') {
        response.writeHead(308, {
          Location: options.publicOrigin! + url.pathname + url.search,
          'Cache-Control': 'no-store',
        });
        response.end();
        return;
      }
    }
    const path = url.pathname;
    if (path === '/api' || path.startsWith('/api/')) {
      // No cross-origin access at all: the app is served from the API's own origin.
      if (request.method === 'OPTIONS') {
        send(response, 404, fail('not_found', 'Not found.').body());
        return;
      }
      await answerApi(request, response, path, url);
      return;
    }
    // The development pages and the clock do not exist here, whatever the method.
    const dev = path === '/dev' || path.startsWith('/dev/');
    if (dev || (request.method !== 'GET' && request.method !== 'HEAD')) {
      send(response, 404, fail('not_found', 'Not found.').body());
      return;
    }
    serveStatic(webRoot, path, response);
  }

  async function answerApi(
    request: IncomingMessage,
    response: ServerResponse,
    path: string,
    url: URL,
  ) {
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
      logFailure('Request failed', error);
      if (!response.headersSent && !response.destroyed) {
        send(response, 500, { error: { code: 'invalid_request', message: 'Internal error.' } });
      }
    }
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    if (hosted) {
      // Browsers that reached the origin once keep to HTTPS for a year. Subdomains are left
      // alone: the owner's other names are not this service's to decide.
      response.setHeader('Strict-Transport-Security', 'max-age=31536000');
      response.setHeader('Referrer-Policy', 'no-referrer');
      response.setHeader('X-Content-Type-Options', 'nosniff');
      await handleHosted(request, response);
      return;
    }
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
      await answerApi(request, response, path, url);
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
      logFailure('Request failed', error);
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
    server.listen(options.port ?? 0, options.listenHost ?? '127.0.0.1', () => done());
  });
  const port = (server.address() as AddressInfo).port;
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);

  const sweepMs = options.sweepMs ?? 30_000;
  const sweeps = sweepMs > 0 ? setInterval(() => void sweepSafely(context), sweepMs) : null;
  if (hosted && !signIn.open && signIn.allowlist.size === 0) {
    log('Sign-in is closed: no address is on CRYPTOCHAT_SIGN_IN_ALLOWLIST.');
  }

  let shutdown: Promise<void> | undefined;
  return {
    url: hosted
      ? `http://${hostForUrl(options.listenHost ?? '127.0.0.1')}:${port}`
      : `http://127.0.0.1:${port}`,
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
    await mailer?.close();
    await db.end();
    await limiterDb?.end();
  }
}

function hostForUrl(host: string) {
  if (host === '0.0.0.0') return '127.0.0.1';
  if (host === '::') return '[::1]';
  return isIP(host) === 6 ? `[${host}]` : host;
}

async function sweepSafely(context: Context) {
  try {
    const { sweep, rewritePurged } = await import('./messages.ts');
    await sweep(context);
    const { purgeReports } = await import('./contacts.ts');
    await purgeReports(context);
    const { purgeUsernameHolds } = await import('./accounts.ts');
    await purgeUsernameHolds(context);
    await context.limiter.purge();
    await rewritePurged(context);
  } catch (error) {
    context.logFailure('Sweep failed', error);
  }
}
