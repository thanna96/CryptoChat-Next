import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultRateLimits } from '../src/context.ts';
import { harness } from './harness.ts';
import { hosted } from './hosted.ts';
import { until } from './smtp.ts';

// Anyone who knows an address can ask for its codes and guess them. None of that may keep the
// person who reads the mailbox out.

const { code, codeDay } = defaultRateLimits;
const email = 'ada@example.invalid';

async function lockable(t: Parameters<typeof harness>[0]) {
  const h = await harness(t, { rateLimits: { code, codeDay } });
  const ask = (to = email) => h.call('POST', '/auth/code', { body: { email: to } });
  const enter = (value: string, from = email) =>
    h.call('POST', '/auth/verify', { body: { email: from, code: value } });
  const mail = () => h.service.context.mail!.messages.filter((message) => message.to === email);
  /** Uses up the day's codes the way a stranger would. */
  const useUp = async () => {
    for (let sent = 1; sent <= codeDay.count; sent += 1) {
      assert.equal((await ask()).status, 202);
      if (sent % code.count === 0 && sent < codeDay.count) h.clock.offset += code.seconds + 1;
    }
    assert.equal((await ask()).status, 429);
  };
  return { ...h, ask, enter, mail, useUp };
}

test('using up an address’s codes does not lock its owner out', async (t) => {
  const s = await lockable(t);
  await s.useUp();
  const last = s.mail()[0]!;
  assert.match(last.backup!, /^\d{4}( \d{4}){4}$/);

  // Hours later no code can be sent and the last one has expired. The backup code still works.
  s.clock.offset += 20 * 3600;
  assert.equal((await s.ask()).status, 429);
  assert.equal((await s.enter(last.code)).body.error.code, 'code_invalid');
  assert.equal((await s.enter(last.backup!, 'bea@example.invalid')).status, 400);
  const signedIn = await s.enter(last.backup!);
  assert.equal(signedIn.status, 200, JSON.stringify(signedIn.body));
  assert.ok(signedIn.body.grant);

  // It works once. Signing in starts the count again, and another round ends the same way.
  assert.equal((await s.enter(last.backup!)).body.error.code, 'code_invalid');
  await s.useUp();
  assert.equal((await s.enter(s.mail()[0]!.backup!.replaceAll(' ', ''))).status, 200);
});

test('guessing an address’s codes does not lock its owner out', async (t) => {
  const s = await lockable(t);
  const guess = (n: number) => String(n).padStart(6, '0');
  await s.ask();
  assert.equal(s.mail()[0]!.backup, undefined, 'an ordinary mail has only the code');
  // A stranger burns the code before its owner can enter it, and keeps guessing.
  for (let n = 0; n < 30; n += 1)
    if (guess(n) !== s.mail()[0]!.code) assert.equal((await s.enter(guess(n))).status, 400);
  assert.equal((await s.enter(s.mail()[0]!.code)).body.error.code, 'code_invalid');

  await s.ask();
  const { backup } = s.mail()[0]!;
  assert.ok(backup);
  // Neither more guesses nor more requests end the backup code.
  for (let n = 0; n < 30; n += 1) await s.enter(guess(n));
  await s.ask();
  assert.equal((await s.enter('0'.repeat(20))).body.error.code, 'code_invalid');
  assert.equal((await s.enter(backup)).status, 200);
});

test('signing in ends every other code of the address, and a backup code ends after a day', async (t) => {
  const s = await lockable(t);
  for (let sent = 0; sent < code.count; sent += 1) await s.ask();
  const { code: current, backup } = s.mail()[0]!;
  assert.equal((await s.enter(current)).status, 200);
  assert.equal((await s.enter(backup!)).body.error.code, 'code_invalid');

  for (let sent = 0; sent < code.count; sent += 1) await s.ask();
  const late = s.mail()[0]!.backup!;
  s.clock.offset += 86_400;
  assert.equal((await s.enter(late)).body.error.code, 'code_invalid');
  await s.ask();
  const { rows } = await s.service.context.db.query('select 1 from backup_codes');
  assert.equal(rows.length, 0, 'the next request removes expired ones');
});

test('a hosted backup code is mailed only to an address that may sign in', async (t) => {
  const listed = 'listed@example.invalid';
  const h = await hosted(t, { allowlist: [listed] });
  const ask = (to: string) => h.call('POST', '/api/auth/code', { body: { email: to } });
  for (const to of [listed, 'unlisted@example.invalid'])
    for (let sent = 0; sent < code.count; sent += 1) assert.equal((await ask(to)).status, 202);
  await until(() => h.smtp.received.length === code.count);
  // Mail goes out two at a time, so the last one can arrive before its neighbour.
  const mails = h.smtp.received.filter((mail) => /backup code/.test(mail.data));
  assert.equal(mails.length, 1);
  assert.deepEqual(mails[0]!.to, [listed]);
  assert.match(mails[0]!.data, /content-transfer-encoding: 7bit/i);
  const backup = /^\d{4}(?: \d{4}){4}$/m.exec(mails[0]!.data)![0];

  // The database shows no difference, and holds the code only as a keyed hash.
  const { rows } = await h.service.context.db.query('select * from backup_codes');
  assert.equal(rows.length, 2);
  assert.doesNotMatch(JSON.stringify(rows), new RegExp(backup.replaceAll(' ', '')));
  const enter = (from: string) =>
    h.call('POST', '/api/auth/verify', { body: { email: from, code: backup } });
  assert.equal((await enter('unlisted@example.invalid')).status, 400);
  assert.equal((await enter(listed)).status, 200);
  assert.deepEqual(h.logs, []);
});

test('one client cannot use up the day’s mail', async (t) => {
  const day = { count: 6, seconds: 86_400 };
  const h = await harness(t, { rateLimits: { codeClientDay: day } });
  const ask = (n: number) =>
    h.call('POST', '/auth/code', { body: { email: `n${n}@example.invalid` } });
  for (let n = 0; n < day.count; n += 1) assert.equal((await ask(n)).status, 202);
  assert.equal((await ask(99)).status, 429);
  h.clock.offset += day.seconds;
  assert.equal((await ask(99)).status, 202);
});
