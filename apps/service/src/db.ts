import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

// Whole-second times and sequence numbers fit safely in a JavaScript number.
pg.types.setTypeParser(20, (value: string) => Number(value));

export type Db = pg.Pool;
export type Tx = pg.PoolClient;

/** Connections per service process. The cluster allows 40 in all. */
export const poolSize = 10;
/** A request waiting longer than this for a free connection fails instead of queueing on. */
export const poolWaitMs = 10_000;

/**
 * Where the database is. A socket directory is the local build's private cluster. A URL is a TCP
 * connection, always with TLS and a verified certificate: `sslmode` and other TLS settings in the
 * URL are ignored, so a provider's URL cannot turn verification off.
 */
export type DatabaseTarget =
  { socket: string; database?: string; user?: string } | { url: string; ca?: string };

export type ConnectOptions = {
  max?: number;
  log?: (line: string) => void;
};

const urlTlsParameters = [
  'ssl',
  'sslmode',
  'sslcert',
  'sslkey',
  'sslrootcert',
  'sslpassword',
  'uselibpqcompat',
];

/**
 * The URL without its TLS parameters. Throws on anything but a direct postgres URL. Neon's pooled
 * host ends in `-pooler`. Its PgBouncer refuses the session settings `connect` asks for.
 */
export function databaseUrl(value: string, name = 'CRYPTOCHAT_DATABASE_URL'): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} is not a valid URL.`);
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error(`${name} must start with postgres://.`);
  }
  if (!url.hostname) throw new Error(`${name} needs a host.`);
  if (/^[^.]+-pooler\./.test(url.hostname)) {
    throw new Error(`${name} must be the direct connection string, not the pooled one.`);
  }
  for (const parameter of urlTlsParameters) url.searchParams.delete(parameter);
  return url.toString();
}

export function connect(where: DatabaseTarget | string, options: ConnectOptions = {}): Db {
  const target = typeof where === 'string' ? { socket: where } : where;
  const common = {
    max: options.max ?? poolSize,
    connectionTimeoutMillis: poolWaitMs,
    // The local cluster sets these itself. A managed database may not, so every session asks.
    statement_timeout: 30_000,
    idle_in_transaction_session_timeout: 60_000,
    // A failed statement is logged with placeholders only, never its parameters. A commit is
    // answered only once it is durable, and where the database replicates its log, on the replicas
    // too. Set here, no default of the role or database can turn it off.
    options: '-c log_parameter_max_length_on_error=0 -c synchronous_commit=on',
  };
  const pool =
    'url' in target
      ? new pg.Pool({
          ...common,
          connectionString: databaseUrl(target.url),
          ssl: {
            rejectUnauthorized: true,
            minVersion: 'TLSv1.2',
            ...(target.ca ? { ca: target.ca } : {}),
          },
        })
      : new pg.Pool({
          ...common,
          host: target.socket,
          database: target.database ?? 'cryptochat',
          user: target.user ?? 'cryptochat',
          port: 5432,
        });
  // An idle connection that the database drops, as in a restart, would otherwise end the process.
  // The pool discards it and opens a new one for the next request.
  const log = options.log ?? ((line: string) => console.error(line));
  pool.on('error', (error) => log('Database connection lost: ' + error.message));
  // The pool listens only to idle connections. One that drops while in use fails its query, which
  // the caller handles, and also reports the loss here. Without a listener that ends the process.
  pool.on('connect', (client) => client.on('error', () => undefined));
  return pool;
}

/** Runs `work` in one read-committed transaction and rolls back on any error. */
export async function transaction<T>(db: Db, work: (tx: Tx) => Promise<T>): Promise<T> {
  const tx = await db.connect();
  try {
    await tx.query('begin');
    const result = await work(tx);
    await tx.query('commit');
    return result;
  } catch (error) {
    await tx.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    tx.release();
  }
}

const writerLock = 7_262_001;

/**
 * Taken before drawing from `change_seq`. It is held to commit, so a sequence number that sync
 * has seen as committed is never followed by a lower one committing later.
 */
export async function lockWriter(tx: Tx) {
  await tx.query('select pg_advisory_xact_lock($1)', [writerLock]);
}

/** Readers wait for writers in flight, so a cursor never skips a number still uncommitted. */
export async function lockReader(tx: Tx) {
  await tx.query('select pg_advisory_xact_lock_shared($1)', [writerLock]);
}

export async function nextSeq(tx: Tx): Promise<number> {
  const { rows } = await tx.query<{ seq: number }>("select nextval('change_seq') as seq");
  return rows[0]!.seq;
}

const migrationsDirectory = new URL('../migrations/', import.meta.url);
const migrationName = /^(\d{3})_[a-z0-9_]+\.sql$/;
const migrationLock = 7_262_000;

export type Migration = { name: string; sql: string; checksum: string };

/**
 * Reads `NNN_name.sql` files in name order. Refuses any other `.sql` file and two files with one
 * number, so a misnamed migration fails loudly instead of being skipped.
 */
export function readMigrations(directory: string | URL = migrationsDirectory): Migration[] {
  const base = typeof directory === 'string' ? directory : fileURLToPath(directory);
  const names = readdirSync(base)
    .filter((name) => name.endsWith('.sql'))
    .sort();
  const numbers = new Map<string, string>();
  return names.map((name) => {
    const match = migrationName.exec(name);
    if (!match) throw Error(`Migration ${name} must be named NNN_lowercase_words.sql.`);
    const clash = numbers.get(match[1]!);
    if (clash) throw Error(`Migrations ${clash} and ${name} share a number.`);
    numbers.set(match[1]!, name);
    // Line endings do not count, so a checkout with CRLF endings matches.
    const sql = readFileSync(join(base, name), 'utf8').replaceAll('\r\n', '\n');
    return { name, sql, checksum: createHash('sha256').update(sql).digest('hex') };
  });
}

/**
 * Applies every migration not yet recorded, in name order, in one transaction under an advisory
 * lock. Safe to run repeatedly and from several processes at once: a second runner waits, then
 * finds nothing to do. If the process or the database dies part way, nothing is recorded or
 * applied and the next run starts again.
 *
 * A file that arrives later with a lower number than one already applied is applied after it.
 * Migration authors must therefore never depend on a migration with a higher number, never edit
 * or rename a migration once merged, and keep each file runnable inside a transaction.
 *
 * Refuses to start when an applied migration changed or is missing from this checkout, which
 * means the database belongs to other code.
 */
export async function migrate(db: Db, directory?: string | URL): Promise<string[]> {
  const files = readMigrations(directory);
  const applied: string[] = [];
  await transaction(db, async (tx) => {
    await tx.query('select pg_advisory_xact_lock($1)', [migrationLock]);
    await tx.query(
      'create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())',
    );
    // Databases created before checksums were recorded get them from the files on first run.
    await tx.query('alter table schema_migrations add column if not exists checksum text');
    const { rows } = await tx.query<{ name: string; checksum: string | null }>(
      'select name, checksum from schema_migrations',
    );
    const recorded = new Map(rows.map((row) => [row.name, row.checksum]));
    const known = new Set(files.map((file) => file.name));
    const missing = [...recorded.keys()].filter((name) => !known.has(name)).sort();
    if (missing.length) {
      throw Error(
        `The database has migrations this checkout does not: ${missing.join(', ')}. ` +
          'Run the newer code, or reset the local data.',
      );
    }
    for (const file of files) {
      if (!recorded.has(file.name)) continue;
      const checksum = recorded.get(file.name);
      if (checksum === null) {
        await tx.query('update schema_migrations set checksum = $2 where name = $1', [
          file.name,
          file.checksum,
        ]);
      } else if (checksum !== file.checksum) {
        throw Error(`Migration ${file.name} changed after it was applied. Add a new one instead.`);
      }
    }
    for (const file of files) {
      if (recorded.has(file.name)) continue;
      await tx.query(file.sql);
      await tx.query('insert into schema_migrations (name, checksum) values ($1, $2)', [
        file.name,
        file.checksum,
      ]);
      applied.push(file.name);
    }
  });
  return applied;
}
