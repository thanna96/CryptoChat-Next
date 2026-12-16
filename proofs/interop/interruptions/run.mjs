import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readdir, readFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, webkit } from '@playwright/test';
import { delivery } from './delivery.mjs';
import { withProfile } from './process.mjs';

const engines = { chromium, webkit };
const which = process.argv[2];
if (!Object.hasOwn(engines, which) || process.platform === 'win32') {
  throw Error('Choose chromium or webkit on a POSIX host.');
}

// Scan only closed disposable profiles, never following links or logging file contents.
async function checkProfile(directory, markers) {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile());
  assert.ok(files.length);
  for (const file of files) {
    const bytes = await readFile(join(file.parentPath, file.name));
    assert.ok(
      !markers.some((marker) => bytes.includes(marker)),
      'Found synthetic plaintext on disk',
    );
  }
}

async function exercise(work, server) {
  const marker = randomUUID();
  const markers = [Buffer.from(marker), Buffer.from(marker, 'utf16le')];
  const web = 'web-' + marker;
  const peer = 'peer-' + marker;
  const profile = (name, run) => withProfile(engines[which], join(work, name), server.url, run);
  const pins = new Map();
  const enroll = (name, client, run, options) =>
    profile(name, async (tab) => {
      const hash = await tab.call('open', client, true, null, options);
      assert.ok(Array.isArray(hash) && hash.length === 32);
      pins.set(name, { client, hash });
      return run(tab);
    });
  async function restore(name, tab, options) {
    const { client, hash } = pins.get(name);
    const actual = await tab.call('open', client, false, hash, options);
    assert.ok(Array.isArray(actual), 'Installation held at reopen');
  }
  const reopen = (name, run) =>
    profile(name, async (tab) => {
      await restore(name, tab);
      return run(tab);
    });
  const expectRoom = async (tab, outbox = null) => {
    assert.deepEqual(await tab.call('inspect'), { members: 2, epoch: 1, outbox });
  };
  const expectDelivery = (...attempts) =>
    assert.deepEqual(server.state(), { attempts, accepted: [...new Set(attempts)] });

  const firstPackage = await enroll('reader', 2, (tab) => {
    console.log(which, tab.version, 'persistent profiles, CoreCrypto 12.0.0');
    return tab.call('keyPackage');
  });
  const welcome = await enroll('writer', 1, async (tab) => {
    await tab.call('createRoom');
    return tab.call('invite', firstPackage);
  });
  await reopen('reader', async (tab) => {
    await tab.call('joinRoom', welcome);
    await expectRoom(tab);
  });
  // Copy a *closed* disposable profile only. Keep it private and offline until the rollback control.
  await cp(join(work, 'reader'), join(work, 'before-delivery'), { recursive: true });

  for (const point of ['encrypted', 'checkpointed']) {
    // Neither interrupted installation retries. One is reused later for a credential check.
    const pkg = await reopen('reader', (tab) => tab.call('keyPackage'));
    await enroll(point, 1, async (tab) => {
      await tab.call('createRoom');
      await tab.call('invite', pkg);
      await expectRoom(tab);
    });
    await reopen(point, (tab) => tab.interrupt(point, 'queue', web, 0, point));
    await reopen(point, (tab) => expectRoom(tab));
    expectDelivery();
    console.log(
      'Killed before transaction return at',
      point,
      'with no outbox or submission on reopen',
    );
  }

  const queued = await reopen('writer', async (tab) => {
    await expectRoom(tab);
    await tab.offline(true);
    const digest = await tab.call('queue', web, 0);
    await tab.kill();
    return digest;
  });
  expectDelivery();
  await checkProfile(join(work, 'writer'), markers);
  await reopen('writer', async (tab) => {
    await expectRoom(tab, queued);
    for (let attempt = 0; attempt < 3; attempt++) {
      const successor = await tab.newTab();
      assert.equal(await successor.call('anotherWriter'), false);
      await tab.close();
      await restore('writer', successor, { wait: true });
      await expectRoom(successor, queued);
      tab = successor;
    }
    assert.equal(await tab.call('queue', web, 1), 'occupied');
    await tab.offline(true);
    assert.equal(await tab.call('submit', 'first'), 'offline');
    expectDelivery();
    await expectRoom(tab, queued);
    await tab.offline(false);
    await Promise.race([
      server.firstAccepted(),
      tab.call('submit', 'first').then(() => {
        throw Error('Unexpected reply to the first submission');
      }),
    ]);
    expectDelivery('first');
    const disconnected = server.disconnected();
    await tab.kill();
    await disconnected;
  });
  console.log(
    'Recovered one committed offline packet, transferred the lock three times and lost the HTTP reply',
  );
  await reopen('writer', async (tab) => {
    await expectRoom(tab, queued);
    await tab.interrupt('acknowledged', 'submit', 'first', true);
  });
  expectDelivery('first', 'first');
  await reopen('writer', async (tab) => {
    await expectRoom(tab, queued);
    assert.equal(await tab.call('submit', 'first'), 'cleared');
    await tab.kill();
  });
  await reopen('writer', async (tab) => {
    await expectRoom(tab);
    assert.equal(await tab.call('submit', 'first'), 'empty');
    expectDelivery('first', 'first', 'first');
    await tab.call('queue', web, 1);
    assert.equal(await tab.call('submit', 'next'), 'cleared');
  });
  console.log('Two byte-identical retries, one stored packet, no resend after committed clearance');

  await reopen('reader', async (tab) => {
    await tab.call('receive', 'first', web, 0, 'altered');
    await tab.call('receive', 'next', web, 1);
    await tab.interrupt('decrypted', 'receive', 'first', web, 0, 'interrupt');
  });
  await reopen('reader', async (tab) => {
    await tab.call('receive', 'next', web, 1, 'replay');
    await tab.call('receive', 'first', web, 0);
    await tab.kill();
  });
  await checkProfile(join(work, 'reader'), markers);
  await reopen('reader', async (tab) => {
    await tab.call('receive', 'first', web, 0, 'replay');
    await tab.call('queue', peer, 0);
    assert.equal(await tab.call('submit', 'reply'), 'cleared');
  });
  await reopen('writer', (tab) => tab.call('receive', 'reply', peer, 0));
  await reopen('writer', (tab) => tab.call('receive', 'reply', peer, 0, 'replay'));
  assert.ok(!markers.some(server.contains), 'Found synthetic plaintext in a packet');
  console.log('No exact text marker in queued writer, restarted reader or submitted messages');
  console.log(
    'Checked altered and reordered packets, interrupted decrypt, redelivery and replay both ways',
  );

  const pkg = await reopen('reader', (tab) => tab.call('keyPackage'));
  await enroll(
    'add',
    1,
    async (tab) => {
      await tab.call('createRoom');
      await tab.interrupt('membership', 'invite', pkg);
    },
    { interruptAdd: true },
  );
  const attempts = ['first', 'first', 'first', 'next', 'reply', 'commit'];
  expectDelivery(...attempts);
  await reopen('add', async (tab) => {
    assert.deepEqual(await tab.call('inspect'), { members: 1, epoch: 0, outbox: null });
  });
  console.log(
    'STOP — fixture accepted the Add commit, restored writer still has one member at epoch zero',
  );

  await profile('checkpointed', async (tab) => {
    assert.equal(await tab.call('open', 1, false, pins.get('writer').hash), 'substituted');
  });
  await profile('writer', (tab) => tab.call('corruptWrappingRecord'));
  await profile('writer', async (tab) => {
    assert.equal(await tab.call('checkCorruption'), 'unwrap refused');
  });
  console.log('Held a different credential under the same client ID and a corrupted wrapped key');

  await rename(join(work, 'reader'), join(work, 'after-delivery'));
  await rename(join(work, 'before-delivery'), join(work, 'reader'));
  await reopen('reader', async (tab) => {
    await expectRoom(tab);
    assert.equal(await tab.call('receive', 'first', web, 0), 'decrypted');
  });
  expectDelivery(...attempts);
  console.log(
    'STOP — an older protected profile with the same credential and epoch decrypted the replay',
  );
}

const here = import.meta.dirname;
const work = await mkdtemp(join(tmpdir(), 'cryptochat-interruptions-'));
let server;
try {
  const staged = execFileSync('sh', [join(here, '../../bindings/prepare.sh'), 'browser'], {
    encoding: 'utf8',
    env: { ...process.env, TMPDIR: work },
  }).trim();
  const assets = join(staged, 'web');
  await cp(join(here, '../browser'), assets, { recursive: true });
  await cp(join(assets, 'interruptions.js'), join(assets, 'stage.js'));
  server = await delivery(assets);
  await exercise(work, server);
} finally {
  server?.close();
  await rm(work, { recursive: true, force: true, maxRetries: 3 });
}
