import { readdirSync, readFileSync } from 'node:fs';
import pg from 'pg';

// Whole-second times and sequence numbers fit safely in a JavaScript number.
pg.types.setTypeParser(20, (value: string) => Number(value));

export type Db = pg.Pool;
export type Tx = pg.PoolClient;

export function connect(host: string, database = 'cryptochat', user = 'cryptochat'): Db {
  return new pg.Pool({ host, database, user, port: 5432, max: 10 });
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

const migrations = new URL('../migrations/', import.meta.url);

/** Applies every migration not yet recorded, in order. Safe to run repeatedly. */
export async function migrate(db: Db): Promise<string[]> {
  const applied: string[] = [];
  await transaction(db, async (tx) => {
    await tx.query('select pg_advisory_xact_lock(7262000)');
    await tx.query(
      'create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())',
    );
    const { rows } = await tx.query<{ name: string }>('select name from schema_migrations');
    const done = new Set(rows.map((row) => row.name));
    const files = readdirSync(migrations)
      .filter((name) => /^\d{3}_[a-z0-9_]+\.sql$/.test(name))
      .sort();
    for (const name of files) {
      if (done.has(name)) continue;
      await tx.query(readFileSync(new URL(name, migrations), 'utf8'));
      await tx.query('insert into schema_migrations (name) values ($1)', [name]);
      applied.push(name);
    }
  });
  return applied;
}
