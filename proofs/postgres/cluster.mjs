// All server state lives under a fresh owner-only directory. No existing cluster,
// connection environment variables, service files or TCP listeners are used.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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

// Fail clearly when a distribution package lacks a tool instead of skipping a check.
export function requireTools(bin, ...names) {
  const missing = names.filter((name) => !existsSync(join(bin, name)));
  if (missing.length)
    throw Error(`PostgreSQL tools missing from pg_config --bindir: ${missing.join(', ')}`);
}

// An optional third argument adds server settings, given the private root directory.
export function database(t, restore, { settings } = {}) {
  const bin = execFileSync('pg_config', ['--bindir'], options).trim();
  // A short Unix socket path also works on macOS with its long system TMPDIR.
  const root = mkdtempSync('/tmp/cryptochat-postgres-');
  const data = join(root, 'data');
  const clients = new Set();
  // WAL receivers and background queries. They are killed before the server stops,
  // because a fast shutdown waits for a connected receiver, even a paused one.
  const processes = new Set();
  let attemptedStart = false;
  const control = (...args) =>
    execFileSync(join(bin, 'pg_ctl'), ['-D', data, '-w', '-t', '20', ...args], {
      ...options,
      stdio: 'pipe',
    });

  t.after(() => {
    for (const child of processes)
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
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
      ...(settings ? settings(root) : []),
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
  // Stop without restarting. Mode immediate simulates losing the server.
  function stop(mode = 'fast') {
    control('stop', '-m', mode);
  }

  // Run statements in a separate psql process and collect its exit code and output,
  // including warnings. The process can be signalled while it waits.
  function background(statement, user = 'operator', db = 'postgres') {
    const child = spawn(psql, args(user, db), { env, stdio: ['pipe', 'pipe', 'pipe'] });
    processes.add(child);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    const result = new Promise((resolve) =>
      child.on('close', (code, signal) => resolve({ code, signal, stdout: stdout.trim(), stderr })),
    );
    child.stdin.end(statement + '\n');
    return { child, result };
  }
  function attempt(statement, user = 'operator', db = 'postgres') {
    const { status, stdout, stderr } = spawnSync(psql, args(user, db), {
      ...options,
      input: statement + '\n',
    });
    return { status, stdout: stdout.trim(), stderr };
  }

  async function until(check, what, ms = 10000) {
    const end = performance.now() + ms;
    while (performance.now() < end) {
      if (check()) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw Error('Timed out waiting for ' + what);
  }

  // Stream WAL through a physical slot into a directory with pg_receivewal. When
  // synchronous, the server acknowledges a commit only after this receiver flushed it.
  async function receive(directory, { name = 'witness', synchronous = true } = {}) {
    requireTools(bin, 'pg_receivewal');
    mkdirSync(directory, { mode: 0o700 });
    sql(`SELECT pg_create_physical_replication_slot('${name}', true)`);
    const conninfo = `host=${root} port=5432 user=operator application_name=${name}`;
    const child = spawn(
      join(bin, 'pg_receivewal'),
      ['-D', directory, '-d', conninfo, '--slot', name, '--synchronous', '--no-loop', '-w'],
      { env, stdio: ['ignore', 'ignore', 'pipe'] },
    );
    processes.add(child);
    let log = '';
    child.stderr.on('data', (chunk) => (log += chunk));
    const exited = new Promise((resolve) =>
      child.on('exit', (code, signal) => resolve({ code, signal, log })),
    );
    const state = () =>
      sql(
        `SELECT state || '|' || sync_state FROM pg_stat_replication WHERE application_name = '${name}'`,
      );
    await until(() => state().startsWith('streaming|'), 'the WAL receiver to stream');
    if (synchronous) {
      appendFileSync(join(data, 'postgresql.conf'), `synchronous_standby_names = '${name}'\n`);
      sql('SELECT pg_reload_conf()');
      await until(() => state() === 'streaming|sync', 'the WAL receiver to become synchronous');
    }
    return {
      child,
      exited,
      pause: () => child.kill('SIGSTOP'),
      resume: () => child.kill('SIGCONT'),
      kill: () => child.kill('SIGKILL'),
    };
  }

  // A restored server can still be replaying WAL when pg_ctl returns.
  if (!restore) t.diagnostic('PostgreSQL ' + sql('show server_version'));
  return {
    ...{ sql, load, connect, tool, verifyBackup, restart, root, data },
    ...{ bin, stop, background, attempt, until, receive },
  };
}
