// A private PostgreSQL cluster: owner-only Unix socket in a short directory and no TCP listener.
// It never touches the default Homebrew cluster, `brew services` or connection variables.
import { execFileSync, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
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
  /** Port of the socket and, with `tcp`, of the TLS listener on 127.0.0.1. */
  port: number;
  stop(): void;
};

/** Tests only: also listen on 127.0.0.1 with TLS required, as a managed database would. */
export type TcpOptions = { port: number; cert: string; key: string };

const user = 'cryptochat';
const database = 'cryptochat';

type Postmaster = { pid: number; dataDir: string; socket: string };

/** Reads `postmaster.pid`, which a crash can leave behind. */
function readPostmaster(data: string): Postmaster | null {
  const file = join(data, 'postmaster.pid');
  if (!existsSync(file)) return null;
  const lines = readFileSync(file, 'utf8').split('\n');
  const pid = Number(lines[0]);
  if (!Number.isSafeInteger(pid) || pid <= 0) return { pid: 0, dataDir: '', socket: '' };
  return { pid, dataDir: lines[1] ?? '', socket: lines[4] ?? '' };
}

/** The command line of a process, or null when it is gone. */
export function commandLine(pid: number): string | null {
  try {
    // A process that exited but was not yet reaped has an empty command line.
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ').trim() || null;
  } catch {
    // No procfs, as on macOS.
  }
  const ps = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', env });
  return (ps.status === 0 && ps.stdout.trim()) || null;
}

/**
 * What the process named in `postmaster.pid` is. After a crash and a reboot the number can belong
 * to an unrelated process, which must never be signalled. The postmaster works in its data
 * directory, which Linux shows as `/proc/<pid>/cwd`. Elsewhere its command line names it.
 */
function classify(recorded: Postmaster, data: string): 'ours' | 'gone' | 'other' | 'postgres' {
  if (recorded.pid <= 0) return 'gone';
  const command = commandLine(recorded.pid);
  if (command === null || command === '') return 'gone';
  if (!/postgres/.test(command)) return 'other';
  try {
    if (readlinkSync(`/proc/${recorded.pid}/cwd`) === realpathSync(data)) return 'ours';
  } catch {
    // No procfs, as on macOS.
  }
  const named = [data, recorded.dataDir].some((dir) => dir && command.includes(`-D ${dir}`));
  return named ? 'ours' : 'postgres';
}

/** Removes a socket directory this module created, and nothing else. */
function removeSocketDirectory(socket: string) {
  if (/^\/tmp\/cryptochat-pg-[A-Za-z0-9]+$/.test(socket)) {
    rmSync(socket, { recursive: true, force: true });
  }
}

export function isRunning(bin: string, data: string) {
  if (!existsSync(join(data, 'PG_VERSION'))) return false;
  const recorded = readPostmaster(data);
  if (!recorded || classify(recorded, data) !== 'ours') return false;
  return (
    spawnSync(join(bin, 'pg_ctl'), ['status', '-D', data], { env, stdio: 'ignore' }).status === 0
  );
}

/**
 * Stops the cluster if it runs, and clears what a crash left behind: a `postmaster.pid` naming a
 * process that is gone or is not PostgreSQL, and the socket directory of the previous start.
 * `immediate` stops without a checkpoint, as a crash would; the next start recovers from the log.
 */
export function stopCluster(bin: string, data: string, mode: 'fast' | 'immediate' = 'fast') {
  const recorded = readPostmaster(data);
  if (!recorded) return;
  const owner = classify(recorded, data);
  if (owner === 'postgres') {
    throw Error(
      `${join(data, 'postmaster.pid')} names a running PostgreSQL that does not use this data ` +
        'directory. Stop that server or remove the file.',
    );
  }
  if (owner === 'ours' && isRunning(bin, data)) {
    execFileSync(join(bin, 'pg_ctl'), ['stop', '-D', data, '-m', mode, '-w', '-t', '30'], {
      env,
      stdio: 'pipe',
    });
  } else if (owner !== 'ours') {
    // PostgreSQL refuses to start while the file names a live process, and this one is not ours.
    rmSync(join(data, 'postmaster.pid'), { force: true });
  }
  removeSocketDirectory(recorded.socket);
}

function databaseExists(bin: string, socket: string, port = 5432) {
  const query = spawnSync(
    join(bin, 'psql'),
    [
      '-X',
      '-p',
      String(port),
      '-h',
      socket,
      '-U',
      user,
      '-d',
      'postgres',
      '-tAc',
      `select 1 from pg_database where datname = '${database}'`,
    ],
    { encoding: 'utf8', env },
  );
  if (query.status !== 0) throw Error('Could not query the local cluster: ' + query.stderr.trim());
  return query.stdout.trim() === '1';
}

/**
 * Creates the cluster in `data` on first use, then starts it with its socket in a new short
 * directory under /tmp, which keeps the socket path inside the macOS 104-character limit.
 */
export function startCluster(
  data: string,
  options: { log?: string; bin?: string; tcp?: TcpOptions } = {},
): Cluster {
  const bin = options.bin ?? findPostgres();
  if (!existsSync(join(data, 'PG_VERSION'))) {
    // Initialize beside the target and move it into place, so an interrupted first start leaves
    // no half-made cluster that the next start would take for a real one.
    const partial = data + '.partial';
    rmSync(partial, { recursive: true, force: true });
    mkdirSync(partial, { recursive: true, mode: 0o700 });
    execFileSync(
      join(bin, 'initdb'),
      [
        '-D',
        partial,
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
      join(partial, 'postgresql.conf'),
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
    if (existsSync(data)) {
      if (readdirSync(data).length) throw Error(`${data} is not empty and holds no cluster.`);
      rmdirSync(data);
    }
    renameSync(partial, data);
  }
  // A cluster left running by an earlier crash uses a socket directory that may be gone.
  stopCluster(bin, data);
  const socket = mkdtempSync('/tmp/cryptochat-pg-');
  const port = options.tcp?.port ?? 5432;
  let listen = `-k ${socket} -c listen_addresses=`;
  if (options.tcp) {
    // Only TLS connections from 127.0.0.1 are accepted over TCP. The socket stays trusted.
    writeFileSync(
      join(data, 'pg_hba.conf'),
      'local all all trust\nhostssl all all 127.0.0.1/32 trust\nhost all all all reject\n',
    );
    listen =
      `-k ${socket} -c listen_addresses=127.0.0.1 -c port=${port} -c ssl=on ` +
      `-c ssl_cert_file=${options.tcp.cert} -c ssl_key_file=${options.tcp.key}`;
  }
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
      listen,
    ],
    { env, stdio: 'pipe' },
  );
  // Also covers a first start that stopped between creating the cluster and the database.
  if (!databaseExists(bin, socket, port)) {
    execFileSync(join(bin, 'createdb'), ['-p', String(port), '-h', socket, '-U', user, database], {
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
    port,
    stop() {
      try {
        stopCluster(bin, data);
      } finally {
        rmSync(socket, { recursive: true, force: true });
      }
    },
  };
}
