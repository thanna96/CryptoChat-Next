import assert from 'node:assert/strict';
import test from 'node:test';
import { database } from '../postgres/cluster.mjs';
import { profiles } from './profiles.mjs';

const engine = process.argv[2];
if (!['chromium', 'webkit'].includes(engine)) throw Error('Choose chromium or webkit');

const hour = 3_600_000;
const transfer = 168 * hour;
const before = [
  { id: 'unread', accepted: hour, read: null },
  { id: 'late', accepted: 0, read: 167 * hour },
  { id: 'transit', accepted: 1, read: null },
  { id: 'cleared', accepted: hour, read: null },
  { id: 'shortened', accepted: hour, read: 150 * hour },
  { id: 'expired', accepted: 0, read: null },
];
const after = [...before.slice(0, 3), { id: 'shortened', accepted: hour, read: 144 * hour }];
const names = ['a_phone', 'b_web', 'a_web', 'b_phone'];

// The test operator binds each database session to an independently observed
// KeyPackage. A Basic credential or matching client ID alone never approves one.
async function invite(sponsor, target, group, substitute) {
  if (group !== 'chat' && sponsor.name[0] !== target.name[0]) return null;
  const pkg = await target.call('keyPackage');
  const members = (await sponsor.sql('SELECT grants()')).split('\n');
  const approval = members.includes(target.name) ? pkg : null;
  if (substitute) {
    const other = await substitute.call('keyPackage');
    assert.equal(await sponsor.call('add', group, other, approval), null);
  }
  const invitation = await sponsor.call('add', group, pkg, approval);
  if (!invitation) return null;
  const { commit, welcome } = invitation;
  if (substitute) {
    assert.equal(await substitute.call('rejected', 'join', group, welcome), 'OrphanWelcome');
    await substitute.call('roster', group, []);
  }
  await target.call('join', group, welcome);
  return commit;
}

async function checkRoster(members, group, epoch) {
  const labels = members.map((entry) => entry.name);
  for (const device of members) {
    assert.equal(await device.call('roster', group, labels), epoch);
  }
}

async function link(members, sponsor, target, expired, substitute) {
  assert.equal(await invite(sponsor, target, 'chat'), null);
  assert.equal(await target.sql('SELECT grants()'), '');
  assert.equal(await sponsor.sql(`SELECT approve('link_${target.name}', '${target.name}')`), 't');
  const commit = await invite(sponsor, target, 'chat', substitute);
  assert.ok(commit?.length);
  for (const member of members) {
    if (member !== sponsor) assert.equal(await member.call('apply', commit), true);
  }
  members.push(target);
  await checkRoster(members, 'chat', members.length - 1);
  assert.deepEqual(await target.call('inventory'), []);
  assert.equal(
    await target.call('rejected', 'receive', expired, 'a_phone', 'expired'),
    'MessageEpochTooOld',
  );
}

async function history(sponsor, target, outsider, substitute) {
  const group = 'history-' + target.name;
  await sponsor.call('createRoom', group);
  assert.equal(await invite(sponsor, outsider, group), null);
  assert.ok(await invite(sponsor, target, group, substitute));
  await checkRoster([sponsor, target], group, 1);
  const packets = await sponsor.call('pack', group, before, transfer);
  const ids = packets.map((packet) => packet.id);
  assert.deepEqual(ids, ['unread', 'late', 'transit', 'cleared', 'shortened']);
  // One millisecond later the transit record expires, one ID is missing, and
  // the first read of another record has moved earlier.
  assert.ok((await target.sql('SELECT grants()')).split('\n').includes(sponsor.name));
  const args = [group, packets, sponsor.name, after, transfer + 1];
  // A routing mix-up on the second item must leave both original packets retryable.
  const mixed = [packets[0], { ...packets[1], bytes: packets[3].bytes }];
  await assert.rejects(
    target.call('unpack', group, mixed, sponsor.name, after, transfer + 1),
    /Changed envelope/,
  );
  assert.deepEqual(await target.call('inventory'), []);
  // Poison the denied ciphertext. Any attempt to open a discarded packet
  // would now fail inside the SDK, even before a final display filter.
  for (const packet of packets.slice(2)) packet.bytes = [0];
  assert.equal(await target.call('unpack', ...args), 2);
  assert.equal(await target.call('rejected', 'unpack', ...args), 'DuplicateMessage');
  assert.deepEqual(await target.call('inventory'), before.slice(0, 2));
  for (const device of [sponsor, target]) {
    await device.call('wipe', group);
    await device.call('roster', group, []);
  }
}

// Re-read permissions before encryption. A stale MLS group must also hold if
// the service has moved on, even if the caller knows the new roster version.
async function send(device, entry) {
  const grants = (await device.sql('SELECT grants()')).split('\n').filter(Boolean);
  return device.call('send', entry, grants);
}

const message = (id) => ({ id, accepted: transfer + 2, read: null });

async function exchange(db, devices) {
  const [a, b, aw, bp] = devices;
  const all = [];
  for (const device of devices) assert.equal(await device.sql('SELECT subscribe()'), 't');
  await aw.disconnect();
  await bp.disconnect();
  for (const sender of devices) {
    const id = 'from_' + sender.name;
    const packet = await send(sender, message(id));
    const submit = `SELECT submit('${id}', 3)`;
    assert.equal(await sender.sql(submit), 't');
    assert.equal(await sender.sql(submit), 't');
    all.push(id);
    assert.equal(db.sql(`SELECT first_delivery IS NULL FROM messages WHERE id='${id}'`), 't');
    if (sender === a) {
      assert.deepEqual(await b.call('inventory'), before);
      for (const offline of [aw, bp]) await offline.restore();
      await checkRoster(devices, 'chat', 3);
    }
    for (const target of devices) {
      assert.ok((await target.sql('SELECT inbox(true)')).split('\n').includes(id));
      if (target === sender) continue;
      await target.call('receive', packet, sender.name, id);
      assert.equal(
        await target.call('rejected', 'receive', packet, sender.name, id),
        'DuplicateMessage',
      );
      const sameAccount = sender.name[0] === target.name[0];
      assert.equal(await target.sql(`SELECT acknowledge('${id}')`), sameAccount ? 'f' : 't');
    }
  }
  for (const device of devices) {
    const entries = await device.call('inventory');
    assert.deepEqual(
      entries.map((m) => m.id).filter((id) => id.startsWith('from_')),
      all,
    );
  }
  assert.equal(db.sql('SELECT count(*) FROM copies'), '16');
  assert.equal(db.sql('SELECT count(first_delivery) FROM messages'), '4');
}

async function revoke(db, devices) {
  const [a, b, aw, bp] = devices;
  const pid = await bp.sql('SELECT pg_backend_pid()');
  const queued = await send(a, message('queued'));
  assert.equal(await a.sql("SELECT submit('queued',3)"), 't');
  assert.match(await bp.sql('SELECT inbox(true)'), /queued/);
  assert.ok((await send(aw, message('stale'))).length);
  assert.equal(await b.sql("SELECT remove_device('b_phone')"), 't');
  assert.equal(await bp.sql('SELECT pg_backend_pid()'), pid);
  for (const query of ['grants()', 'inbox()', 'inbox(true)']) {
    assert.equal(await bp.sql('SELECT ' + query), '');
  }
  for (const query of ["acknowledge('queued')", "submit('removed',4)", 'subscribe()']) {
    assert.equal(await bp.sql('SELECT ' + query), 'f');
  }
  assert.equal(await aw.sql("SELECT submit('stale',3)"), 'f');
  assert.equal(await send(aw, message('between')), null);
  assert.equal(await send(bp, message('denied')), null);
  assert.equal(db.sql("SELECT count(*) FROM messages WHERE id IN ('stale','removed')"), '0');

  // Force delivery of a previously copied packet outside the access check.
  // The old recipient can still decrypt it until it learns of the removal.
  await bp.call('receive', queued, a.name, 'queued');
  const removal = await b.call('remove', bp.name);
  for (const device of [a, aw]) assert.equal(await device.call('apply', removal), true);
  await checkRoster([a, b, aw], 'chat', 4);
  const fresh = await send(aw, message('fresh'));
  assert.equal(await aw.sql("SELECT submit('fresh',4)"), 't');
  assert.equal(db.sql("SELECT count(*) FROM copies WHERE message='fresh'"), '3');
  for (const device of [a, b]) await device.call('receive', fresh, aw.name, 'fresh');
  // Even when the relay hands out the new packet, no application plaintext.
  assert.equal(
    await bp.call('rejected', 'receive', fresh, aw.name, 'fresh'),
    'BufferedFutureMessage',
  );
  assert.equal(await bp.call('apply', removal), false);
  await bp.call('roster', 'chat', []);
  assert.equal(await bp.call('rejected', 'receive', fresh, aw.name, 'fresh'), 'Other');
  const retained = (await bp.call('inventory')).map((copy) => copy.id);
  assert.ok(retained.includes('queued') && !retained.includes('fresh'));
  await bp.disconnect();
  await bp.restore();
  await bp.call('roster', 'chat', []);
  assert.equal(await bp.call('rejected', 'receive', fresh, aw.name, 'fresh'), 'Other');
}

test('four installations, selective transfer and removal', { timeout: 150000 }, async (t) => {
  const db = database(t);
  db.load('links.sql');
  db.sql(`
    INSERT INTO requests (ticket,target,approver,expires) VALUES
      ('link_a_web','a_web','a_phone',60),
      ('link_b_phone','b_phone','b_web',60),
      ('loser','a_laptop','a_phone',60);
    UPDATE room SET tick=1;
  `);
  const open = await profiles(t, engine);
  const devices = [];
  for (const name of names) devices.push({ name, sql: db.connect(name), ...(await open(name)) });
  const [a, b, aw, bp] = devices;
  const substitute = await open('a_web', 'contender');
  assert.notDeepEqual(aw.hash, substitute.hash);
  await a.call('createRoom', 'chat');
  assert.ok(await invite(a, b, 'chat'));
  const members = [a, b];
  await checkRoster(members, 'chat', 1);
  let expired;
  for (const entry of before) {
    const bytes = await send(a, entry);
    await b.call('receive', bytes, a.name, entry.id);
    if (entry.id === 'expired') expired = bytes;
  }
  await link(members, a, aw, expired, substitute);
  assert.equal(await a.sql("SELECT approve('loser','a_laptop')"), 'f');
  assert.equal(db.sql('SELECT grants()', 'a_laptop'), '');
  await history(a, aw, b, substitute);
  await link(members, b, bp, expired);
  await history(b, bp, a);
  t.diagnostic('Both sponsors transferred two of six originals. Substitution and replay rejected.');
  await exchange(db, devices);
  t.diagnostic('Four senders, 16 copies, four messages acknowledged by recipients.');
  await revoke(db, devices);
  t.diagnostic('Removed member retained old traffic only. Three current members share epoch 4.');
});
