import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium, webkit } from '@playwright/test';
import { handoff } from './handoff.mjs';
import { launchProfile } from './profile.mjs';

const app = 'org.example.cryptochat.syntheticinterop';
const here = fileURLToPath(new URL('.', import.meta.url));
const engines = { chromium, webkit };
const which = process.argv[2] ?? 'webkit';
const mobile = which === 'simulator-safari';
if (
  process.platform !== 'darwin' ||
  process.arch !== 'arm64' ||
  !(mobile || Object.hasOwn(engines, which))
) {
  throw Error('Use webkit, chromium or simulator-safari on an Apple silicon Mac with Xcode.');
}

const execute = (tool, args, env = process.env) =>
  execFileSync(tool, args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
const simctl = (...args) => execute('xcrun', ['simctl', ...args]);

async function native(device, folder, step) {
  const result = join(folder, 'result');
  await rm(result, { force: true });
  simctl('launch', '--terminate-running-process', device, app, step);
  const end = Date.now() + 30000;
  while (Date.now() < end) {
    const status = await readFile(result, 'utf8').catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    const accepted =
      step === 'reinstall'
        ? ['Held surviving key', 'Held empty installation'].includes(status)
        : status === 'OK';
    if (accepted) {
      simctl('terminate', device, app);
      console.log('Swift passed', step, status);
      return;
    }
    if (status) throw Error('Swift failed at ' + step + ' (' + status + ')');
    await delay(100);
  }
  throw Error('Swift timed out at ' + step);
}

async function browser(bridge, device, work, step) {
  if (mobile) {
    await bridge.step(step, (url) => simctl('openurl', device, url + '&discard'));
  } else {
    const context = await launchProfile(engines[which], join(work, 'profile'));
    try {
      await context.route('**/*', (route) =>
        route
          .request()
          .url()
          .startsWith(bridge.origin + '/')
          ? route.continue()
          : route.abort(),
      );
      const page = await context.newPage();
      await bridge.step(step, (url) => page.goto(url));
      if (step === 'send') {
        const companion = await context.newPage();
        await bridge.step('second-tab', (url) => companion.goto(url));
        console.log(which, 'blocked the second writer');
      }
    } finally {
      await context.close();
    }
  }
  console.log(which, 'passed', step);
}

async function run() {
  const work = await mkdtemp(join(tmpdir(), 'cryptochat-roundtrip-'));
  const stage = (flavor) =>
    execute('sh', [join(here, '../bindings/prepare.sh'), flavor], {
      ...process.env,
      TMPDIR: work,
    });
  let device, bridge;
  try {
    const web = stage('browser');
    const swift = stage('simulator');
    const assets = join(web, 'web');
    await cp(join(here, 'browser'), assets, { recursive: true });
    await cp(join(here, 'ios'), swift, { recursive: true });
    device = simctl(
      'create',
      'Temporary CryptoChat interop',
      'com.apple.CoreSimulator.SimDeviceType.iPhone-17',
    );
    simctl('boot', device);
    const build = join(work, 'build');
    execute('xcodebuild', [
      '-quiet',
      '-project',
      join(swift, 'Interop.xcodeproj'),
      '-scheme',
      'Interop',
      '-configuration',
      'Release',
      '-sdk',
      'iphonesimulator',
      '-destination',
      'id=' + device,
      '-derivedDataPath',
      build,
      'build',
    ]);
    simctl('bootstatus', device);
    const bundle = join(build, 'Build/Products/Release-iphonesimulator/Interop.app');
    simctl('install', device, bundle);
    const root = simctl('get_app_container', device, app, 'data');
    const folder = join(root, 'Documents');
    bridge = await handoff(assets, folder);
    const phone = (step) => native(device, folder, step);
    const page = (step) => browser(bridge, device, work, step);
    await phone('prepare');
    await page('send');
    await phone('reply');
    await page('receive');
    await phone('replay');
    await page('replay');
    const database = join(root, 'Library/Application Support/probe.db');
    await rename(database, database + '.held');
    await phone('missing-database');
    await rename(database + '.held', database);
    await phone('missing-key');
    await page('missing-database');
    await page('missing-key');
    bridge.close();
    bridge = null;
    simctl('uninstall', device, app);
    simctl('install', device, bundle);
    const fresh = simctl('get_app_container', device, app, 'data');
    await native(device, join(fresh, 'Documents'), 'reinstall');
    console.log('Synthetic SDK exchange complete. Identity verification remains unproven.');
  } finally {
    try {
      bridge?.close();
      if (device) {
        try {
          simctl('shutdown', device);
        } finally {
          simctl('delete', device);
        }
      }
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }
}

await run();
