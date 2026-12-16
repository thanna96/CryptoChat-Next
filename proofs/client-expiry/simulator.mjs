import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const app = 'org.example.cryptochat.syntheticexpiry';
export const cover = app + '.cover';
const env = { ...process.env, DEVELOPER_DIR: '/Applications/Xcode.app/Contents/Developer' };
const execute = (tool, args, input) =>
  execFileSync(tool, args, { encoding: 'utf8', input, env }).trim();
const xcrun = (...args) => execute('xcrun', args);
const sim = (...args) => xcrun('simctl', ...args);

export async function build(folder) {
  const binary = join(folder, 'Expiry');
  xcrun(
    '--sdk',
    'iphonesimulator',
    'swiftc',
    '-parse-as-library',
    '-target',
    'arm64-apple-ios17.0-simulator',
    join(here, 'Probe.swift'),
    '-o',
    binary,
  );
  // The second bundle is an inert foreground window on the same fresh simulator.
  for (const id of [app, cover]) {
    const bundle = join(folder, id + '.app');
    await mkdir(bundle);
    await copyFile(binary, join(bundle, 'Expiry'));
    await copyFile(join(here, 'policy.js'), join(bundle, 'policy.js'));
    execute(
      'plutil',
      ['-convert', 'xml1', '-o', join(bundle, 'Info.plist'), '-'],
      JSON.stringify({
        CFBundleExecutable: 'Expiry',
        CFBundleIdentifier: id,
        CFBundleName: 'Expiry',
        CFBundleVersion: '1',
        CFBundlePackageType: 'APPL',
        UILaunchScreen: {},
        UIApplicationSceneManifest: { UIApplicationSupportsMultipleScenes: false },
      }),
    );
  }
}

async function read(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

// Require both the task operation for this process and the most recent
// application state. A background callback or a quiet timer isn't sufficient.
async function waitForSuspension(device, pid) {
  const end = Date.now() + 15000;
  const target = 'app<' + app + '(';
  while (Date.now() < end) {
    await delay(1000);
    const log = execFileSync(
      'xcrun',
      [
        'simctl',
        'spawn',
        device,
        'log',
        'show',
        '--last',
        '20s',
        '--style',
        'compact',
        '--predicate',
        'process == "runningboardd" AND eventMessage CONTAINS "' + target + '"',
      ],
      { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const state = log
      .split('\n')
      .findLast((line) => line.includes('Calculated state for ' + target));
    if (log.includes('>:' + pid + '] Suspending task.') && state?.includes('running-suspended')) {
      console.log('RunningBoard suspended the background app');
      return;
    }
  }
  throw Error('Could not confirm OS suspension for the test app');
}

export async function simulator(folder) {
  if (process.platform !== 'darwin' || process.arch !== 'arm64')
    throw Error('Requires Apple silicon and Xcode.');
  await build(folder);
  const device = sim(
    'create',
    'Temporary synthetic expiry',
    'com.apple.CoreSimulator.SimDeviceType.iPhone-17',
  );
  const close = () => {
    try {
      sim('shutdown', device);
    } finally {
      sim('delete', device);
    }
  };
  try {
    sim('bootstatus', device, '-b');
    for (const id of [app, cover]) sim('install', device, join(folder, id + '.app'));
    console.log('iOS simulator', sim('getenv', device, 'SIMULATOR_RUNTIME_VERSION'));
    const root = sim('get_app_container', device, app, 'data');
    const path = (name) => join(root, 'Documents', name);
    const inspect = async () => {
      const records = {};
      for (const key of ['guard', 'copy']) {
        const record = await read(path(key));
        if (record !== undefined) records[key] = record;
      }
      return records;
    };
    const write = async (key, record) => {
      await writeFile(path(key + '.new'), JSON.stringify(record));
      await rename(path(key + '.new'), path(key));
    };
    const restore = async (records) => {
      for (const key of ['guard', 'copy']) {
        if (records[key]) await write(key, records[key]);
        else await rm(path(key), { force: true });
      }
    };
    const waitFor = async (phase, seq) => {
      const end = Date.now() + 20000;
      while (Date.now() < end) {
        const report = await read(path('report'));
        if (report?.phase === 'error') throw Error('Swift storage failed');
        if (report?.phase === phase && report.seq === seq) {
          await rm(path('report'));
          return report;
        }
        await delay(40);
      }
      throw Error('Timed out waiting for ' + phase + ' at step ' + seq);
    };
    let pid;
    return {
      inspect,
      clear: () => restore({}),
      restore,
      async run(input, mode, whileAway) {
        const background = mode === 'wake' || mode === 'pause';
        if (mode === 'restart') {
          if (pid) sim('terminate', device, app);
          await whileAway();
        }
        if (background) {
          sim('launch', device, cover);
          const parked = await waitFor('background', input.seq - 1);
          assert.deepEqual(parked.signals, ['inactive', 'background']);
          assert.equal(parked.blank, true);
          if (mode === 'wake') await waitForSuspension(device, pid);
        }
        if (mode === 'pause') {
          const executable = join(sim('get_app_container', device, app, 'app'), 'Expiry');
          assert.equal(execute('ps', ['-p', String(pid), '-o', 'comm=']), executable);
          process.kill(pid, 'SIGSTOP');
          try {
            await delay(200);
            assert.match(execute('ps', ['-p', String(pid), '-o', 'state=']), /^T/);
            await write('clock', input);
            await whileAway();
            assert.deepEqual(await read(path('clock')), input);
          } finally {
            process.kill(pid, 'SIGCONT');
          }
        } else {
          await write('clock', input);
          if (background) {
            await whileAway();
            assert.deepEqual(await read(path('clock')), input);
          }
        }
        if (mode) {
          const next = Number(sim('launch', device, app).split(': ').at(-1));
          assert.ok(Number.isSafeInteger(next) && next > 0);
          if (background) assert.equal(next, pid);
          else assert.notEqual(next, pid);
          pid = next;
        }
        const report = await waitFor('active', input.seq);
        assert.equal(await read(path('clock')), undefined);
        if (mode) {
          assert.equal(report.firstBlank, true);
          if (background)
            assert.deepEqual(report.signals, ['inactive', 'background', 'foreground', 'active']);
        }
        return report;
      },
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}
