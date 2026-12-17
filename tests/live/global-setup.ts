import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..', '..');
const client = join(root, 'apps/client');

function newest(dir: string): number {
  let latest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    latest = Math.max(latest, entry.isDirectory() ? newest(path) : statSync(path).mtimeMs);
  }
  return latest;
}

/**
 * Builds the live web export when it is missing or older than the client or contract source.
 * `CRYPTOCHAT_LIVE_BUILD=1` forces a rebuild.
 */
export default function globalSetup() {
  const index = join(client, 'dist/live/index.html');
  const stale =
    !existsSync(index) ||
    process.env.CRYPTOCHAT_LIVE_BUILD === '1' ||
    Math.max(newest(join(client, 'src')), newest(join(root, 'packages/contracts/src'))) >
      statSync(index).mtimeMs;
  if (!stale) return;
  const build = spawnSync('npm', ['run', 'export:live'], { cwd: root, stdio: 'inherit' });
  if (build.status !== 0) throw new Error('npm run export:live failed');
}
