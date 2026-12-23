/* eslint-disable @typescript-eslint/no-explicit-any */
import assert from 'node:assert/strict';
import test from 'node:test';
import { limits } from '@cryptochat/contracts/live';
import { defaultRateLimits, rateLimitsFromEnv } from '../src/context.ts';
import { fromEnrollment, harness } from './harness.ts';

test('sign-in codes are single use, never reveal accounts and expire', async (t) => {
  const h = await harness(t);
  const unknown = await h.call('POST', '/auth/code', { body: { email: 'nobody@example.invalid' } });
  assert.equal(unknown.status, 202);
  assert.deepEqual(unknown.body, {});
  const bad = await h.call('POST', '/auth/code', { body: { email: 'not an address' } });
  assert.equal(bad.status, 400);

  const email = 'Ada.Example@Example.INVALID';
  await h.call('POST', '/auth/code', { body: { email } });
  const mail = await (await fetch(h.base + '/dev/mail.json')).json();
  assert.equal(mail.messages[0].to, 'ada.example@example.invalid');
  const code = mail.messages[0].code as string;
  assert.match(code, /^\d{6}$/);
  const wrong = code === '000000' ? '111111' : '000000';
  const miss = await h.call('POST', '/auth/verify', { body: { email, code: wrong } });
  assert.equal(miss.status, 400);
  assert.equal(miss.body.error.code, 'code_invalid');
  const ok = await h.call('POST', '/auth/verify', { body: { email, code } });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.account, null);
  assert.equal(ok.body.installation, null);
  assert.equal(JSON.stringify(ok.body).includes('example'), false, 'no address in the grant');
  const again = await h.call('POST', '/auth/verify', { body: { email, code } });
  assert.equal(again.body.error.code, 'code_invalid');

  // Five wrong attempts use up a code.
  await h.call('POST', '/auth/code', { body: { email } });
  const next = (await (await fetch(h.base + '/dev/mail.json')).json()).messages[0].code;
  const other = next === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i += 1) {
    await h.call('POST', '/auth/verify', { body: { email, code: other } });
  }
  const spent = await h.call('POST', '/auth/verify', { body: { email, code: next } });
  assert.equal(spent.body.error.code, 'code_invalid');

  // Expiry on the service clock.
  await h.call('POST', '/auth/code', { body: { email } });
  const late = (await (await fetch(h.base + '/dev/mail.json')).json()).messages[0].code;
  h.clock.offset += limits.codeSeconds + 1;
  const expired = await h.call('POST', '/auth/verify', { body: { email, code: late } });
  assert.equal(expired.body.error.code, 'code_invalid');
});

test('usernames are validated and unique', async (t) => {
  const h = await harness(t);
  const { grant } = await h.signIn('ada@example.invalid');
  const invalid = await h.call('POST', '/account', { body: { grant, username: '1bad' } });
  assert.equal(invalid.body.error.code, 'username_invalid');
  assert.equal(
    (await h.call('POST', '/account', { body: { grant, username: 'ada' } })).status,
    201,
  );
  const { grant: other } = await h.signIn('bea@example.invalid');
  const taken = await h.call('POST', '/account', { body: { grant: other, username: 'ada' } });
  assert.equal(taken.body.error.code, 'username_taken');
  const twice = await h.call('POST', '/account', { body: { grant, username: 'ada_two' } });
  assert.equal(twice.status, 409);
  const signedIn = await h.signIn('ada@example.invalid');
  assert.deepEqual(signedIn.body.account, { username: 'ada' });
});

test('sign-in rate limits answer 429 with retryAfter', async (t) => {
  const h = await harness(t, { rateLimits: { code: { count: 2, seconds: 600 } } });
  const body = { email: 'cy@example.invalid' };
  await h.call('POST', '/auth/code', { body });
  await h.call('POST', '/auth/code', { body });
  const limited = await h.call('POST', '/auth/code', { body });
  assert.equal(limited.status, 429);
  assert.equal(limited.body.error.code, 'rate_limited');
  assert.ok(limited.body.error.retryAfter > 0);
});

test('replacement lifecycle: explicit, stale, idempotent and one winner in a race', async (t) => {
  const h = await harness(t);
  const ada = await h.person('ada', 'iphone');
  const bea = await h.person('bea');
  const conversation = await h.connect(ada, bea);

  // A sign-in alone changes nothing.
  const { grant, body } = await h.signIn(ada.email);
  assert.equal(body.installation.installationId, ada.installationId);
  assert.equal((await h.call('GET', '/me', { session: ada.session })).status, 200);

  // Enrolling without replace is refused and changes nothing: cancel by not confirming.
  const requestId = crypto.randomUUID();
  const refused = await h.call('POST', '/installations', {
    body: { grant, requestId, kind: 'browser' },
  });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, 'installation_active');
  assert.equal(refused.body.error.installation.generation, 1);
  assert.equal((await h.call('GET', '/me', { session: ada.session })).status, 200);

  // Missing acknowledgement and stale generation.
  const unacknowledged = await h.call('POST', '/installations', {
    body: {
      grant,
      requestId,
      kind: 'browser',
      replace: { installationId: ada.installationId, generation: 1 },
    },
  });
  assert.equal(unacknowledged.status, 400);
  const stale = await h.call('POST', '/installations', {
    body: {
      grant,
      requestId,
      kind: 'browser',
      replace: { installationId: ada.installationId, generation: 0, acknowledgeReset: true },
    },
  });
  assert.equal(stale.body.error.code, 'replacement_stale');

  // A long-poll held by the old installation wakes with installation_retired.
  const first = await h.call('GET', '/sync', { session: ada.session });
  const waiting = h.call('GET', `/sync?since=${first.body.next}&wait=20`, { session: ada.session });

  // Two racing replacements: one winner.
  const replace = { installationId: ada.installationId, generation: 1, acknowledgeReset: true };
  const race = await Promise.all([
    h.call('POST', '/installations', { body: { grant, requestId, kind: 'browser', replace } }),
    h.call('POST', '/installations', {
      body: { grant, requestId: crypto.randomUUID(), kind: 'browser', replace },
    }),
  ]);
  const winners = race.filter((r) => r.status === 201);
  assert.equal(winners.length, 1, JSON.stringify(race.map((r) => r.body)));
  const loser = race.find((r) => r.status !== 201)!;
  assert.equal(loser.body.error.code, 'grant_expired', 'the winner spent the grant');
  const web = fromEnrollment('ada', ada.email, winners[0]!.body);
  assert.equal(web.generation, 2);
  assert.equal(winners[0]!.body.replaced, true);
  assert.equal(web.userId, ada.userId);
  assert.notEqual(web.deviceId, ada.deviceId);

  const woken = await waiting;
  assert.equal(woken.status, 401);
  assert.equal(woken.body.error.code, 'installation_retired');
  for (const [method, path] of [
    ['GET', '/me'],
    ['GET', '/contacts'],
    ['GET', '/sync'],
    ['POST', '/crypto/keys/query'],
  ] as const) {
    const denied = await h.call(method, path, {
      session: ada.session,
      body: method === 'POST' ? { body: {} } : undefined,
    });
    assert.equal(denied.body.error.code, 'installation_retired', path);
  }

  // Repeating the winning request returns the original outcome with a working session.
  if (race[0]!.status === 201) {
    const repeat = await h.call('POST', '/installations', {
      body: { grant, requestId, kind: 'browser', replace },
    });
    assert.equal(repeat.status, 201);
    assert.equal(repeat.body.installation.installationId, web.installationId);
    assert.equal(repeat.body.installation.generation, 2);
  }

  // Trust was reset on both sides.
  const contacts = await h.call('GET', '/contacts', { session: bea.session });
  const contact = contacts.body.find((c: any) => c.conversationId === conversation);
  assert.equal(contact.peerGeneration, 2);
  assert.equal(contact.iVerified, false);
  assert.equal(contact.theyVerified, false);
  assert.equal(contact.canMessage, false);
  const old = await h.call('POST', `/contacts/${conversation}/verified`, {
    session: bea.session,
    body: { peerGeneration: 1 },
  });
  assert.equal(old.body.error.code, 'replacement_stale');

  // Logout retires the installation; the next enrollment needs no replacement.
  assert.equal((await h.call('POST', '/logout', { session: web.session })).status, 204);
  assert.equal(
    (await h.call('GET', '/me', { session: web.session })).body.error.code,
    'installation_retired',
  );
  const after = await h.signIn(ada.email);
  assert.equal(after.body.installation, null);
  const third = await h.call('POST', '/installations', {
    body: { grant: after.grant, requestId: crypto.randomUUID(), kind: 'iphone' },
  });
  assert.equal(third.status, 201);
  assert.equal(third.body.installation.generation, 3);
});

test('rate limits can be relaxed or overridden from the environment for local tests', () => {
  assert.deepEqual(rateLimitsFromEnv(undefined), {});
  assert.deepEqual(rateLimitsFromEnv(''), {});
  const relaxed = rateLimitsFromEnv('relaxed');
  assert.deepEqual(Object.keys(relaxed).sort(), Object.keys(defaultRateLimits).sort());
  assert.ok(relaxed.code!.count >= 1000);
  assert.deepEqual(rateLimitsFromEnv('{"code":{"count":50,"seconds":60}}'), {
    code: { count: 50, seconds: 60 },
  });
  assert.throws(() => rateLimitsFromEnv('{"nope":{"count":1,"seconds":1}}'));
  assert.throws(() => rateLimitsFromEnv('{"code":{"count":0,"seconds":60}}'));
  assert.throws(() => rateLimitsFromEnv('fast'));
});
