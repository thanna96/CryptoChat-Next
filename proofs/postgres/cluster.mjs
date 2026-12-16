// All server state lives under a fresh owner-only directory. No existing cluster,
// connection environment variables, service files or TCP listeners are used.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const env = { PATH: process.env.PATH, LC_ALL: 'C' };
const options = { encoding: 'utf8', env, timeout: 30000 };

function initialize(data, bin) {
  execFileSync(
    join(bin, 'initdb'),
    [
      '-D',
      data,
      '-U',
      'operator',
      '--locale=C',
      '--encoding=UTF8',
      '--auth-host=reject',
      '--auth-local=trust',
    ],
    options,
  );
}

export function database(t, restore) {
  const bin = execFileSync('pg_config', ['--bindir'], options).trim();
  // A short Unix socket path also works on macOS with its long system TMPDIR.
  const root = mkdtempSync('/tmp/cryptochat-postgres-');
  const data = join(root, 'data');
  const clients = new Set();
  let attemptedStart = false;
  const control = (...args) =>
    execFileSync(join(bin, 'pg_ctl'), ['-D', data, '-w', '-t', '20', ...args], {
      ...options,
      stdio: 'pipe',
    });

  t.after(() => {
    for (const child of clients) child.stdin.end();
    // pg_ctl can time out while the server keeps starting in the background.
    if (attemptedStart) {
      const { status } = spawnSync(join(bin, 'pg_ctl'), ['status', '-D', data], options);
      if (status === 0) control('stop', '-m', 'fast');
      else if (status !== 3) throw Error('Cannot confirm that the temporary cluster stopped');
    }
    rmSync(root, { recursive: true, force: true });
  });
  // A physical restore supplies a private copy instead of running initdb.
  if (restore) restore(data);
  else initialize(data, bin);
  appendFileSync(
    join(data, 'postgresql.conf'),
    [
      '',
      "listen_addresses = ''",
      "unix_socket_directories = '" + root + "'",
      'unix_socket_permissions = 0700',
      'statement_timeout = 10000',
      'idle_in_transaction_session_timeout = 15000',
      'max_connections = 20',
      "timezone = 'UTC'",
      "log_timezone = 'UTC'",
      '',
    ].join('\n'),
  );
  attemptedStart = true;
  control('start', '-l', join(root, 'server.log'));

  const args = (user, db) => [
    '-X',
    '-qAt',
    '-w',
    '-v',
    'ON_ERROR_STOP=1',
    '-h',
    root,
    '-p',
    '5432',
    '-U',
    user,
    '-d',
    db,
  ];
  const psql = join(bin, 'psql');
  function sql(statement, user = 'operator', db = 'postgres') {
    return execFileSync(psql, args(user, db), { ...options, input: statement + '\n' }).trim();
  }
  function load(file, db = 'postgres') {
    sql(readFileSync(new URL(file, import.meta.url), 'utf8'), 'operator', db);
  }
  // Run another server tool, such as pg_dump, against the private socket only.
  function tool(name, ...rest) {
    return execFileSync(join(bin, name), ['-h', root, '-p', '5432', '-U', 'operator', ...rest], {
      ...options,
      input: '',
    });
  }
  function verifyBackup(directory) {
    execFileSync(join(bin, 'pg_verifybackup'), ['--quiet', directory], options);
  }
  // Open connections end with the old server. An immediate stop simulates a crash.
  function restart(mode = 'fast') {
    control('stop', '-m', mode);
    control('start', '-l', join(root, 'server.log'));
  }

  // Keep the same database connection throughout approval races and revocation.
  function connect(user, db = 'postgres') {
    const child = spawn(psql, args(user, db), { env, stdio: ['pipe', 'pipe', 'inherit'] });
    clients.add(child);
    child.on('exit', () => clients.delete(child));
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let busy = false;
    return async function query(statement) {
      if (busy) throw Error('Use separate connections for concurrent operations');
      busy = true;
      try {
        child.stdin.write(statement + ';\n\\echo __end_of_query__\n');
        const rows = [];
        for (;;) {
          const { value, done } = await lines.next();
          if (done) throw Error('Database connection closed before the query completed');
          if (value === '__end_of_query__') return rows.join('\n');
          rows.push(value);
        }
      } finally {
        busy = false;
      }
    };
  }
  // A restored server can still be replaying WAL when pg_ctl returns.
  if (!restore) t.diagnostic('PostgreSQL ' + sql('show server_version'));
  return { sql, load, connect, tool, verifyBackup, restart, root, data };
}
