// Runs the functioning local build: a private PostgreSQL cluster in .local/postgres, the
// service on 127.0.0.1 and the live web export. `--reset` stops everything and deletes .local/.
// `--build` rebuilds the live web export first. Development only, synthetic people only.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  commandLine,
  findPostgres,
  startCluster,
  stopCluster,
} from '../apps/service/src/cluster.ts';
import { connect, migrate } from '../apps/service/src/db.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
// Tests point these elsewhere so they never touch the checkout's own .local/ or export.
const local = process.env.CRYPTOCHAT_LOCAL_DIR || join(root, '.local');
const data = join(local, 'postgres');
const pidFile = join(local, 'service.pid');
const webRoot = process.env.CRYPTOCHAT_WEB_ROOT || join(root, 'apps/client/dist/live');
const args = new Set(process.argv.slice(2));
const port = Number(process.env.CRYPTOCHAT_PORT ?? 4400);

const scriptFile = join(local, 'live.pid');

/**
 * Signals the process recorded in `file` only if its command line still names `marker`. After a
 * crash and a restart the number can belong to an unrelated process. Waits for it to exit.
 */
async function stopRecorded(file, marker) {
  if (!existsSync(file)) return;
  const pid = Number(readFileSync(file, 'utf8'));
  rmSync(file, { force: true });
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return;
  const ours = () => commandLine(pid)?.includes(marker) ?? false;
  if (!ours()) return;
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return;
  }
  for (let waited = 0; waited < 15_000 && ours(); waited += 100) {
    await new Promise((done) => setTimeout(done, 100));
  }
  if (ours()) process.kill(pid, 'SIGKILL');
}

const serviceMarker = join(root, 'apps/service/src/main.ts');
// npm starts this script by its relative path.
const scriptMarker = 'scripts/live.mjs';

if (args.has('--reset')) {
  await stopRecorded(scriptFile, scriptMarker);
  await stopRecorded(pidFile, serviceMarker);
  if (existsSync(data)) {
    try {
      stopCluster(findPostgres(), data);
    } catch (error) {
      console.error('Could not stop the local cluster:', error.message);
      process.exit(1);
    }
  }
  rmSync(local, { recursive: true, force: true });
  console.log('Removed .local/. The next `npm run live` starts empty.');
  process.exit(0);
}

const running = existsSync(scriptFile) ? Number(readFileSync(scriptFile, 'utf8')) : 0;
if (running > 0 && running !== process.pid && commandLine(running)?.includes(scriptMarker)) {
  console.error('`npm run live` is already running for this checkout. Stop it first.');
  process.exit(1);
}
mkdirSync(local, { recursive: true, mode: 0o700 });
writeFileSync(scriptFile, String(process.pid));
// A service left by a killed script still holds the port. It exits when its parent goes, but a
// service from an older script might not.
await stopRecorded(pidFile, serviceMarker);

const fresh = !existsSync(join(data, 'PG_VERSION'));
console.log(
  fresh
    ? 'Creating a private PostgreSQL cluster in .local/postgres'
    : 'Starting the local PostgreSQL cluster',
);
const cluster = startCluster(data, { log: join(local, 'postgres.log') });

let child = null;
let stopping = false;
function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  const finish = () => {
    try {
      cluster.stop();
    } catch (error) {
      console.error('Could not stop the local cluster:', error.message);
      code ||= 1;
    }
    rmSync(pidFile, { force: true });
    rmSync(scriptFile, { force: true });
    console.log('Stopped the service and the local cluster.');
    process.exit(code);
  };
  if (child && child.exitCode === null) {
    child.once('exit', finish);
    child.kill('SIGTERM');
    setTimeout(() => child.kill('SIGKILL'), 10_000).unref();
  } else finish();
}
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

try {
  const db = connect(cluster.socket, cluster.database, cluster.user);
  const applied = await migrate(db);
  await db.end();
  console.log(
    applied.length ? `Applied migrations: ${applied.join(', ')}` : 'Database is up to date',
  );
} catch (error) {
  console.error('Migrations failed:', error.message);
  shutdown(1);
}

if (!stopping && (args.has('--build') || !existsSync(join(webRoot, 'index.html')))) {
  console.log('Building the live web export (npm run export:live)');
  const build = spawnSync('npm', ['run', 'export:live'], { cwd: root, stdio: 'inherit' });
  if (build.status !== 0) {
    console.warn(
      '\nNotice: the live web export did not build. The service still runs and serves a page that' +
        ' explains how to build it. Run `npm run export:live` when the client is ready.\n',
    );
  }
}

if (!stopping) {
  child = spawn(process.execPath, [join(root, 'apps/service/src/main.ts')], {
    cwd: root,
    stdio: ['pipe', 'inherit', 'inherit'],
    env: {
      ...process.env,
      CRYPTOCHAT_DB_HOST: cluster.socket,
      CRYPTOCHAT_DB_NAME: cluster.database,
      CRYPTOCHAT_DB_USER: cluster.user,
      CRYPTOCHAT_PORT: String(port),
      CRYPTOCHAT_MAIL: 'sink',
      CRYPTOCHAT_WEB_ROOT: webRoot,
      CRYPTOCHAT_EXIT_WITH_PARENT: '1',
    },
  });
  writeFileSync(pidFile, String(child.pid));
  child.on('exit', (code) => {
    if (!stopping) {
      console.error(`The service stopped (exit ${code}).`);
      shutdown(code || 1);
    }
  });
  const base = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 100 && !stopping; attempt += 1) {
    try {
      const response = await fetch(base + '/api/health');
      if (response.ok) break;
    } catch {
      // Not listening yet.
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  if (!stopping) {
    console.log(
      `\nCryptoChat local build\n  App:  ${base}/\n  Mail: ${base}/dev/mail\n\nPress Ctrl+C to stop.`,
    );
  }
}
