// Reads the service configuration from the environment. See docs/hosting.md for every name.
//
// Local mode is the default and behaves as it always has: loopback only, the development mail
// sink when the live script asks for it. Hosted mode is chosen with CRYPTOCHAT_DEPLOYMENT=hosted
// and fails closed: it refuses to start with any development setting, without a public HTTPS
// origin, without a TLS database URL or SMTP, or without saying whether a proxy is in front.
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { normalizeEmail } from './accounts.ts';
import { rateLimitsFromEnv } from './context.ts';
import { databaseUrl, type DatabaseTarget } from './db.ts';
import type { SmtpOptions } from './mail.ts';

export type Deployment = 'local' | 'hosted';

export type Config = {
  deployment: Deployment;
  listenHost: string;
  port: number;
  /** Hosted only: the one origin people use, such as `https://chat.example.invalid`. */
  publicOrigin?: string;
  /** Hosted only: proxies in front that append to X-Forwarded-For. 0 trusts no header. */
  proxyHops: number;
  /** Hosted only, with a proxy: the header in which the proxy puts the client address. */
  clientHeader?: string;
  database: DatabaseTarget;
  mail: { kind: 'none' } | { kind: 'sink' } | { kind: 'smtp'; smtp: SmtpOptions };
  /** Open registration, or only the listed addresses. */
  signIn: { open: boolean; allowlist: string[] };
  adjustableClock: boolean;
  clockOffset: number;
  rateLimits: ReturnType<typeof rateLimitsFromEnv>;
  webRoot?: string;
  exitWithParent: boolean;
};

export class ConfigError extends Error {}

const loopbackHosts = new Set(['127.0.0.1', '::1', 'localhost']);

function integer(value: string, name: string, min: number, max: number) {
  if (!/^\d+$/.test(value.trim())) throw new ConfigError(`${name} must be a whole number.`);
  const number = Number(value.trim());
  if (number < min || number > max) {
    throw new ConfigError(`${name} must be between ${min} and ${max}.`);
  }
  return number;
}

/** Reads a file named by `<name>_FILE`, else the variable itself. Secrets can then be files. */
function secret(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const file = env[name + '_FILE'];
  if (file) {
    try {
      return readFileSync(file, 'utf8').trim();
    } catch {
      throw new ConfigError(`${name}_FILE cannot be read.`);
    }
  }
  return env[name] || undefined;
}

/** A certificate authority as PEM text in `<name>`, or in the file `<name>_FILE`. */
function pem(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const file = env[name + '_FILE'];
  let text = env[name] || undefined;
  if (file) {
    if (text) throw new ConfigError(`Set ${name} or ${name}_FILE, not both.`);
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      throw new ConfigError(`${name}_FILE cannot be read.`);
    }
  }
  if (text !== undefined && !text.includes('-----BEGIN CERTIFICATE-----')) {
    throw new ConfigError(`${name} must hold a PEM certificate.`);
  }
  return text;
}

/** Checks a public origin: HTTPS, a host name, nothing after it. Returns it in canonical form. */
export function publicOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError('CRYPTOCHAT_PUBLIC_ORIGIN is not a valid URL.');
  }
  if (url.protocol !== 'https:') {
    throw new ConfigError('CRYPTOCHAT_PUBLIC_ORIGIN must use https://.');
  }
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new ConfigError('CRYPTOCHAT_PUBLIC_ORIGIN must be an origin only, without a path.');
  }
  if (isIP(url.hostname.replace(/^\[|\]$/g, '')) || loopbackHosts.has(url.hostname)) {
    throw new ConfigError('CRYPTOCHAT_PUBLIC_ORIGIN must be a domain name.');
  }
  return url.origin;
}

function allowlist(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      try {
        return normalizeEmail(entry);
      } catch {
        // The entry itself is not repeated: it is an address.
        throw new ConfigError('CRYPTOCHAT_SIGN_IN_ALLOWLIST has an entry that is not an address.');
      }
    });
}

/** Names that only the local development build may set. Hosted mode refuses each of them. */
export const developmentSettings = [
  'CRYPTOCHAT_CLOCK',
  'CRYPTOCHAT_CLOCK_OFFSET',
  'CRYPTOCHAT_RATE_LIMITS',
  'CRYPTOCHAT_EXIT_WITH_PARENT',
] as const;

/** Names that only hosted mode reads. Local mode refuses them, so nothing half-applies. */
export const hostedSettings = [
  'CRYPTOCHAT_PUBLIC_ORIGIN',
  'CRYPTOCHAT_PROXY_HOPS',
  'CRYPTOCHAT_CLIENT_IP_HEADER',
  'CRYPTOCHAT_SMTP_HOST',
  'CRYPTOCHAT_SMTP_PORT',
  'CRYPTOCHAT_SMTP_TLS',
  'CRYPTOCHAT_SMTP_USER',
  'CRYPTOCHAT_SMTP_PASSWORD',
  'CRYPTOCHAT_SMTP_PASSWORD_FILE',
  'CRYPTOCHAT_SMTP_CA',
  'CRYPTOCHAT_SMTP_CA_FILE',
  'CRYPTOCHAT_MAIL_FROM',
] as const;

export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const deployment = (env.CRYPTOCHAT_DEPLOYMENT || 'local').trim();
  if (deployment !== 'local' && deployment !== 'hosted') {
    throw new ConfigError('CRYPTOCHAT_DEPLOYMENT must be `local` or `hosted`.');
  }
  const hosted = deployment === 'hosted';

  if (hosted) {
    for (const name of developmentSettings) {
      if (env[name])
        throw new ConfigError(`${name} is a development setting. Hosted mode refuses it.`);
    }
    if (env.CRYPTOCHAT_MAIL && env.CRYPTOCHAT_MAIL !== 'smtp') {
      throw new ConfigError('Hosted mode sends mail by SMTP only. Set CRYPTOCHAT_MAIL=smtp.');
    }
  } else {
    for (const name of hostedSettings) {
      if (env[name]) throw new ConfigError(`${name} applies to hosted mode only.`);
    }
    if (env.CRYPTOCHAT_MAIL === 'smtp') {
      throw new ConfigError('The local build never sends mail. Use CRYPTOCHAT_MAIL=sink.');
    }
  }

  const listenHost = (env.CRYPTOCHAT_LISTEN_HOST || (hosted ? '0.0.0.0' : '127.0.0.1')).trim();
  if (!hosted && !loopbackHosts.has(listenHost)) {
    throw new ConfigError('The local build listens on loopback only.');
  }
  if (listenHost !== 'localhost' && !isIP(listenHost)) {
    throw new ConfigError('CRYPTOCHAT_LISTEN_HOST must be an IP address.');
  }
  const port = integer(env.CRYPTOCHAT_PORT ?? '4400', 'CRYPTOCHAT_PORT', 0, 65_535);

  let origin: string | undefined;
  let proxyHops = 0;
  let clientHeader: string | undefined;
  if (hosted) {
    if (!env.CRYPTOCHAT_PUBLIC_ORIGIN) {
      throw new ConfigError(
        'Hosted mode needs CRYPTOCHAT_PUBLIC_ORIGIN, such as https://chat.example.invalid.',
      );
    }
    origin = publicOrigin(env.CRYPTOCHAT_PUBLIC_ORIGIN);
    if (env.CRYPTOCHAT_PROXY_HOPS === undefined || env.CRYPTOCHAT_PROXY_HOPS === '') {
      throw new ConfigError(
        'Hosted mode needs CRYPTOCHAT_PROXY_HOPS: the number of proxies in front, or 0 for none.',
      );
    }
    proxyHops = integer(env.CRYPTOCHAT_PROXY_HOPS, 'CRYPTOCHAT_PROXY_HOPS', 0, 5);
    clientHeader = env.CRYPTOCHAT_CLIENT_IP_HEADER?.trim().toLowerCase() || undefined;
    if (clientHeader && !/^[a-z0-9-]+$/.test(clientHeader)) {
      throw new ConfigError('CRYPTOCHAT_CLIENT_IP_HEADER must be a header name.');
    }
    if (clientHeader && proxyHops === 0) {
      throw new ConfigError('CRYPTOCHAT_CLIENT_IP_HEADER is trusted only behind a proxy.');
    }
  }

  // `neon env pull` writes the direct connection string under this name. The local build ignores it.
  const neon = 'DATABASE_URL_UNPOOLED';
  const own = 'CRYPTOCHAT_DATABASE_URL';
  const urlName = env[own] || env[own + '_FILE'] ? own : hosted && env[neon] ? neon : undefined;

  let database: DatabaseTarget;
  if (urlName) {
    if (env.CRYPTOCHAT_DB_HOST) {
      throw new ConfigError(`Set ${urlName} or CRYPTOCHAT_DB_HOST, not both.`);
    }
    const url = secret(env, urlName)!;
    try {
      databaseUrl(url, urlName);
    } catch (error) {
      throw new ConfigError((error as Error).message);
    }
    database = {
      url,
      ca: pem(env, 'CRYPTOCHAT_DATABASE_CA'),
    };
  } else if (env.CRYPTOCHAT_DB_HOST) {
    database = {
      socket: env.CRYPTOCHAT_DB_HOST,
      database: env.CRYPTOCHAT_DB_NAME || 'cryptochat',
      user: env.CRYPTOCHAT_DB_USER || 'cryptochat',
    };
  } else {
    throw new ConfigError(
      hosted
        ? 'Hosted mode needs CRYPTOCHAT_DATABASE_URL, or DATABASE_URL_UNPOOLED from Neon.'
        : 'Set CRYPTOCHAT_DB_HOST to the PostgreSQL socket directory, or run `npm run live`.',
    );
  }

  let mail: Config['mail'] = { kind: 'none' };
  if (hosted) {
    const host = env.CRYPTOCHAT_SMTP_HOST;
    const from = env.CRYPTOCHAT_MAIL_FROM;
    if (!host || !from) {
      throw new ConfigError('Hosted mode needs CRYPTOCHAT_SMTP_HOST and CRYPTOCHAT_MAIL_FROM.');
    }
    const smtpPort = integer(env.CRYPTOCHAT_SMTP_PORT ?? '465', 'CRYPTOCHAT_SMTP_PORT', 1, 65_535);
    const tls = (env.CRYPTOCHAT_SMTP_TLS || (smtpPort === 465 ? 'implicit' : 'starttls')).trim();
    if (tls !== 'implicit' && tls !== 'starttls') {
      throw new ConfigError('CRYPTOCHAT_SMTP_TLS must be `implicit` or `starttls`.');
    }
    const user = env.CRYPTOCHAT_SMTP_USER || undefined;
    const password = secret(env, 'CRYPTOCHAT_SMTP_PASSWORD');
    if (Boolean(user) !== Boolean(password)) {
      throw new ConfigError(
        'Set both CRYPTOCHAT_SMTP_USER and CRYPTOCHAT_SMTP_PASSWORD, or neither.',
      );
    }
    mail = {
      kind: 'smtp',
      smtp: {
        host,
        port: smtpPort,
        tls,
        user,
        password,
        from,
        ca: pem(env, 'CRYPTOCHAT_SMTP_CA'),
      },
    };
  } else if (env.CRYPTOCHAT_MAIL === 'sink') {
    mail = { kind: 'sink' };
  } else if (env.CRYPTOCHAT_MAIL) {
    throw new ConfigError('CRYPTOCHAT_MAIL must be `sink` in the local build.');
  }

  const registration = (env.CRYPTOCHAT_REGISTRATION || (hosted ? 'allowlist' : 'open')).trim();
  if (registration !== 'open' && registration !== 'allowlist') {
    throw new ConfigError('CRYPTOCHAT_REGISTRATION must be `open` or `allowlist`.');
  }
  const signIn = {
    open: registration === 'open',
    allowlist: allowlist(env.CRYPTOCHAT_SIGN_IN_ALLOWLIST),
  };
  if (signIn.open && signIn.allowlist.length) {
    throw new ConfigError('CRYPTOCHAT_SIGN_IN_ALLOWLIST needs CRYPTOCHAT_REGISTRATION=allowlist.');
  }

  return {
    deployment,
    listenHost,
    port,
    publicOrigin: origin,
    proxyHops,
    clientHeader,
    database,
    mail,
    signIn,
    adjustableClock: env.CRYPTOCHAT_CLOCK === 'adjustable',
    clockOffset: Number(env.CRYPTOCHAT_CLOCK_OFFSET ?? 0) || 0,
    rateLimits: rateLimitsFromEnv(env.CRYPTOCHAT_RATE_LIMITS),
    webRoot: env.CRYPTOCHAT_WEB_ROOT || undefined,
    exitWithParent: env.CRYPTOCHAT_EXIT_WITH_PARENT === '1',
  };
}
