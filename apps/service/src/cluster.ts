// A private PostgreSQL cluster: owner-only Unix socket in a short directory and no TCP listener.
// It never touches the default Homebrew cluster, `brew services` or connection variables.
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const env = { PATH: process.env.PATH ?? '', LC_ALL: 'C' };

export function findPostgres(): string {
  const candidates: string[] = [];
  if (process.env.CRYPTOCHAT_PG_BIN) candidates.push(process.env.CRYPTOCHAT_PG_BIN);
  try {
    candidates.push(
      execFileSync('pg_config', ['--bindir'], { encoding: 'utf8', env, stdio: 'pipe' }).trim(),
    );
  } catch {
    // Not on PATH.
  }
  candidates.push('/opt/homebrew/opt/postgresql@16/bin', '/usr/local/opt/postgresql@16/bin');
  for (const bin of candidates) {
    if (existsSync(join(bin, 'postgres')) && existsSync(join(bin, 'initdb'))) return bin;
  }
  throw Error(
    'PostgreSQL 16 server binaries were not found. Set CRYPTOCHAT_PG_BIN to their directory.',
  );
}

export type Cluster = {
  bin: string;
  data: string;
  /** Directory holding the Unix socket. Pass it to the service as the database host. */
  socket: string;
  database: string;
  user: string;
  stop(): void;
};

const user = 'cryptochat';
const database = 'cryptochat';

export function isRunning(bin: string, data: string) {
  if (!existsSync(join(data, 'PG_VERSION'))) return false;
  return (
    spawnSync(join(bin, 'pg_ctl'), ['status', '-D', data], { env, stdio: 'ignore' }).status === 0
  );
}

export function stopCluster(bin: string, data: string) {
  if (isRunning(bin, data)) {
    execFileSync(join(bin, 'pg_ctl'), ['stop', '-D', data, '-m', 'fast', '-w', '-t', '30'], {
      env,
      stdio: 'pipe',
    });
  }
}

/**
 * Creates the cluster in `data` on first use, then starts it with its socket in a new short
 * directory under /tmp, which keeps the socket path inside the macOS 104-character limit.
 */
export function startCluster(data: string, options: { log?: string; bin?: string } = {}): Cluster {
  const bin = options.bin ?? findPostgres();
  const fresh = !existsSync(join(data, 'PG_VERSION'));
  if (fresh) {
    mkdirSync(data, { recursive: true, mode: 0o700 });
    execFileSync(
      join(bin, 'initdb'),
      [
        '-D',
        data,
        '-U',
        user,
        '--locale=C',
        '--encoding=UTF8',
        '--auth-local=trust',
        '--auth-host=reject',
      ],
      { env, stdio: 'pipe' },
    );
    appendFileSync(
      join(data, 'postgresql.conf'),
      [
        '',
        "listen_addresses = ''",
        'unix_socket_permissions = 0700',
        "timezone = 'UTC'",
        "log_timezone = 'UTC'",
        'max_connections = 40',
        'statement_timeout = 30000',
        'idle_in_transaction_session_timeout = 60000',
        '',
      ].join('\n'),
    );
  }
  // A cluster left running by an earlier crash uses a socket directory that may be gone.
  stopCluster(bin, data);
  const socket = mkdtempSync('/tmp/cryptochat-pg-');
  execFileSync(
    join(bin, 'pg_ctl'),
    [
      'start',
      '-D',
      data,
      '-w',
      '-t',
      '30',
      '-l',
      options.log ?? join(data, 'server.log'),
      '-o',
      `-k ${socket} -c listen_addresses=`,
    ],
    { env, stdio: 'pipe' },
  );
  if (fresh) {
    execFileSync(join(bin, 'createdb'), ['-h', socket, '-U', user, database], {
      env,
      stdio: 'pipe',
    });
  }
  return {
    bin,
    data,
    socket,
    database,
    user,
    stop() {
      try {
        stopCluster(bin, data);
      } finally {
        rmSync(socket, { recursive: true, force: true });
      }
    },
  };
}
