// Starts the service from environment variables. See apps/service/README.md and docs/hosting.md.
import { systemClock } from './clock.ts';
import { ConfigError, readConfig, type Config } from './config.ts';
import { startService } from './service.ts';

let config: Config;
try {
  config = readConfig();
} catch (error) {
  if (!(error instanceof ConfigError)) throw error;
  console.error(error.message);
  process.exit(1);
}
const hosted = config.deployment === 'hosted';
const service = await startService({
  deployment: config.deployment,
  publicOrigin: config.publicOrigin,
  proxyHops: hosted ? config.proxyHops : undefined,
  clientHeader: config.clientHeader,
  listenHost: config.listenHost,
  databaseTarget: config.database,
  port: config.port,
  mailSink: config.mail.kind === 'sink',
  smtp: config.mail.kind === 'smtp' ? config.mail.smtp : undefined,
  signIn: config.signIn,
  adjustableClock: config.adjustableClock,
  clock: systemClock(config.clockOffset),
  webRoot: config.webRoot,
  rateLimits: hosted ? undefined : config.rateLimits,
});
console.log(
  hosted
    ? `CryptoChat service listening on ${config.listenHost}:${service.port} for ${config.publicOrigin}`
    : `CryptoChat service listening on ${service.url}`,
);

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  // Stops taking connections, lets replies in flight finish, sends queued mail, then closes the
  // database. A platform sends SIGTERM before a deploy replaces the process.
  const code = await service.close().then(
    () => 0,
    () => 1,
  );
  process.exit(code);
}
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
// Set by `npm run live`: its stdin pipe closing means the script is gone, even if it was killed.
if (config.exitWithParent) {
  process.stdin.on('end', () => void stop());
  process.stdin.on('error', () => void stop());
  process.stdin.resume();
}
