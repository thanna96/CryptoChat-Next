import { existsSync, readFileSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import type { ApiError, ErrorCode, InstallationSummary } from '@cryptochat/contracts/live';

const statusOf: Record<ErrorCode, number> = {
  invalid_request: 400,
  unauthenticated: 401,
  installation_retired: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  rate_limited: 429,
  code_invalid: 400,
  grant_expired: 401,
  username_invalid: 400,
  username_taken: 409,
  installation_active: 409,
  replacement_stale: 409,
  not_verified: 403,
  blocked: 403,
  expired: 410,
  too_large: 413,
  state_rolled_back: 401,
};

export class ApiFailure extends Error {
  code: ErrorCode;
  retryAfter?: number;
  installation?: InstallationSummary;
  constructor(
    code: ErrorCode,
    message: string,
    extra: { retryAfter?: number; installation?: InstallationSummary } = {},
  ) {
    super(message);
    this.code = code;
    this.retryAfter = extra.retryAfter;
    this.installation = extra.installation;
  }
  get status() {
    return statusOf[this.code];
  }
  body(): ApiError {
    const error: ApiError['error'] = { code: this.code, message: this.message };
    if (this.retryAfter !== undefined) error.retryAfter = this.retryAfter;
    if (this.installation) error.installation = this.installation;
    return { error };
  }
}

export const fail = (code: ErrorCode, message: string) => new ApiFailure(code, message);

export type Reply = { status: number; body?: unknown };
export const reply = (status: number, body?: unknown): Reply => ({ status, body });

const devOrigins = new Set(['http://localhost:8081', 'http://127.0.0.1:8081']);

export function cors(request: IncomingMessage, response: ServerResponse) {
  const origin = request.headers.origin;
  if (origin && devOrigins.has(origin)) {
    response.setHeader('Access-Control-Allow-Origin', origin);
    response.setHeader('Vary', 'Origin');
    response.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    response.setHeader(
      'Access-Control-Allow-Headers',
      'Authorization, Content-Type, X-CryptoChat-State',
    );
    response.setHeader('Access-Control-Max-Age', '600');
  }
}

export function send(response: ServerResponse, status: number, body?: unknown) {
  response.setHeader('Cache-Control', 'no-store');
  if (body === undefined || status === 204) {
    response.writeHead(status);
    response.end();
    return;
  }
  const text = JSON.stringify(body);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
  });
  response.end(text);
}

/** Largest request body in bytes. Messages and key uploads stay well below it. */
export const maxBody = 256 * 1024;

/** Deepest nesting of objects and arrays a request body may have. */
export const maxDepth = 64;

/** Whether JSON text nests objects and arrays deeper than `limit`. Brackets in strings do not count. */
export function nestingExceeds(text: string, limit: number): boolean {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (c === 0x5c) i += 1;
      else if (c === 0x22) inString = false;
    } else if (c === 0x22) inString = true;
    else if (c === 0x7b || c === 0x5b) {
      depth += 1;
      if (depth > limit) return true;
    } else if (c === 0x7d || c === 0x5d) depth -= 1;
  }
  return false;
}

export async function readJson(request: IncomingMessage): Promise<unknown> {
  const declared = Number(request.headers['content-length'] ?? 0);
  if (declared > maxBody) throw fail('too_large', 'The request body is too large.');
  const hasBody = declared > 0 || request.headers['transfer-encoding'] !== undefined;
  // A page on another site can send a plain-text body without asking first. JSON cannot be sent
  // across sites without a preflight, which only the development origins pass.
  if (hasBody && !/^application\/json\s*(;|$)/i.test(request.headers['content-type'] ?? '')) {
    throw fail('invalid_request', 'Send the body as application/json.');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > maxBody) throw fail('too_large', 'The request body is too large.');
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8');
  // PostgreSQL refuses \u0000 in jsonb and logs the JSON text before it. Refuse it here so no
  // request body reaches the database log.
  if (text.includes('\\u0000')) throw fail('invalid_request', 'The body contains a NUL escape.');
  // Deep nesting overflows the stack when the value is stored or sent on, and the relay would
  // pass it to the other person's client. No request needs more than a few levels.
  if (nestingExceeds(text, maxDepth)) {
    throw fail('invalid_request', 'The body is nested too deeply.');
  }
  try {
    return JSON.parse(text);
  } catch {
    throw fail('invalid_request', 'The body is not valid JSON.');
  }
}

// --- Small validators --------------------------------------------------------------------------

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw fail('invalid_request', 'Expected a JSON object.');
  }
  return value as Record<string, unknown>;
}

export function text(value: unknown, name: string, max = 512): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    throw fail('invalid_request', `Expected ${name}.`);
  }
  return value;
}

export function integer(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw fail('invalid_request', `Expected ${name} as a whole number.`);
  }
  return value;
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function uuid(value: unknown, name: string): string {
  if (typeof value !== 'string' || !uuidPattern.test(value.toLowerCase())) {
    throw fail('invalid_request', `Expected ${name} as a UUID.`);
  }
  return value.toLowerCase();
}
export const isUuid = (value: string) => uuidPattern.test(value);

// --- Static hosting ----------------------------------------------------------------------------

const types: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

const missingPage = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>CryptoChat local build</title></head>
<body style="font-family: system-ui; max-width: 40rem; margin: 3rem auto; padding: 0 1rem">
<h1>The live web export is missing</h1>
<p>Run <code>npm run export:live</code> from the repository root, then reload this page.</p>
</body></html>`;

/**
 * The policy for pages without scripts: the development pages and the missing-export page. They
 * may use inline styles and nothing else, and no other site may frame them.
 */
export const pagePolicy =
  "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/**
 * The policy for the live app. Scripts only from this origin and never inline, with WebAssembly
 * compilation for the crypto SDK. Styles may be inline: React Native Web and Expo write their
 * styles into `<style>` elements at run time, which a hash or nonce cannot cover.
 */
export const appPolicy = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

/** No other site may frame the app or the development pages and steer clicks on them. */
export function refuseFraming(response: ServerResponse, policy = pagePolicy) {
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader('Content-Security-Policy', policy);
}

export function serveStatic(root: string, path: string, response: ServerResponse) {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  refuseFraming(response);
  const index = join(root, 'index.html');
  if (!existsSync(index)) {
    response.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8' });
    response.end(missingPage);
    return;
  }
  let file = index;
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    decoded = '/';
  }
  const candidate = normalize(join(root, decoded));
  const inside = candidate.startsWith(root + sep);
  if (inside && existsSync(candidate)) {
    const stat = statSync(candidate);
    if (stat.isFile()) file = candidate;
    else if (stat.isDirectory() && existsSync(join(candidate, 'index.html'))) {
      file = join(candidate, 'index.html');
    }
  } else if (inside && !extname(decoded) && existsSync(candidate + '.html')) {
    // Expo static exports write one HTML file per route.
    file = candidate + '.html';
  }
  const body = readFileSync(file);
  refuseFraming(response, appPolicy);
  response.writeHead(200, {
    'Content-Type': types[extname(file).toLowerCase()] ?? 'application/octet-stream',
    'Content-Length': body.length,
  });
  response.end(body);
}
