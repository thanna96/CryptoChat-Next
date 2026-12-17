// Starts a disposable PostgreSQL cluster and the real service on an ephemeral loopback port for
// the live browser journey. Prints one JSON line with the URL, then serves until SIGTERM or
// SIGINT and removes everything. Synthetic people only. Run with the web root as argument.
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { systemClock } from '../../apps/service/src/clock.ts';
import { startCluster } from '../../apps/service/src/cluster.ts';
import { rateLimitsFromEnv } from '../../apps/service/src/context.ts';
import { startService } from '../../apps/service/src/service.ts';

const webRoot = resolve(process.argv[2] ?? 'apps/client/dist/live');
const root = mkdtempSync('/tmp/cryptochat-live-test-');
let cluster;
let service;
let stopping = false;

async function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  await service?.close().catch(() => undefined);
  try {
    cluster?.stop();
  } catch (error) {
    console.error('Could not stop the cluster:', error.message);
  }
  rmSync(root, { recursive: true, force: true });
  process.exit(code);
}
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());
// The parent closing stdin means it is gone. Clean up rather than leak a cluster.
process.stdin.on('end', () => void stop());
process.stdin.resume();

try {
  cluster = startCluster(join(root, 'data'), { log: join(root, 'postgres.log') });
  service = await startService({
    databaseHost: cluster.socket,
    database: cluster.database,
    databaseUser: cluster.user,
    port: 0,
    mailSink: true,
    adjustableClock: true,
    clock: systemClock(),
    webRoot,
    rateLimits: rateLimitsFromEnv(process.env.CRYPTOCHAT_RATE_LIMITS ?? 'relaxed'),
  });
  console.log(JSON.stringify({ url: service.url }));
} catch (error) {
  console.error('The live test service did not start:', error?.message ?? error);
  await stop(1);
}
