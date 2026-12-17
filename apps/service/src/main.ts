// Starts the local service from environment variables. See apps/service/README.md.
import { systemClock } from './clock.ts';
import { rateLimitsFromEnv } from './context.ts';
import { startService } from './service.ts';

const host = process.env.CRYPTOCHAT_DB_HOST;
if (!host) {
  console.error(
    'Set CRYPTOCHAT_DB_HOST to the PostgreSQL socket directory, or run `npm run live`.',
  );
  process.exit(1);
}
const port = Number(process.env.CRYPTOCHAT_PORT ?? 4400);
const service = await startService({
  databaseHost: host,
  database: process.env.CRYPTOCHAT_DB_NAME ?? 'cryptochat',
  databaseUser: process.env.CRYPTOCHAT_DB_USER ?? 'cryptochat',
  port,
  mailSink: process.env.CRYPTOCHAT_MAIL === 'sink',
  adjustableClock: process.env.CRYPTOCHAT_CLOCK === 'adjustable',
  clock: systemClock(Number(process.env.CRYPTOCHAT_CLOCK_OFFSET ?? 0) || 0),
  webRoot: process.env.CRYPTOCHAT_WEB_ROOT,
  rateLimits: rateLimitsFromEnv(process.env.CRYPTOCHAT_RATE_LIMITS),
});
console.log(`CryptoChat service listening on ${service.url}`);

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await service.close().catch(() => undefined);
  process.exit(0);
}
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
// Set by `npm run live`: its stdin pipe closing means the script is gone, even if it was killed.
if (process.env.CRYPTOCHAT_EXIT_WITH_PARENT === '1') {
  process.stdin.on('end', () => void stop());
  process.stdin.on('error', () => void stop());
  process.stdin.resume();
}
