// Public entry points against unauthenticated and hostile callers: sign-in codes, verification,
// username checks and contact requests. Synthetic people at example.invalid only.
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import test from 'node:test';
import { Limiter, MailSink, declineHoldSeconds, defaultRateLimits } from '../src/context.ts';
import type { Person } from './harness.ts';
import { stack } from './stack.ts';

const day = 86_400;

test('code issuance answers alike for every address and its limits survive a restart', async (t) => {
  const s = await stack(t, {
    rateLimits: { code: { count: 2, seconds: 600 }, codeDay: { count: 3, seconds: day } },
  });
  await s.person('ada');
  const known = await s.call('POST', '/auth/code', { body: { email: 'ada@example.invalid' } });
  const unknown = await s.call('POST', '/auth/code', { body: { email: 'zed@example.invalid' } });
  assert.deepEqual([known.status, known.body], [202, {}]);
  assert.deepEqual([unknown.status, unknown.body], [202, {}]);

  const email = 'flood@example.invalid';
  const ask = () => s.call('POST', '/auth/code', { body: { email } });
  assert.equal((await ask()).status, 202);
  assert.equal((await ask()).status, 202);
  const limited = await ask();
  assert.equal(limited.status, 429);
  assert.equal(limited.body.error.code, 'rate_limited');
  assert.ok(limited.body.error.retryAfter > 0 && limited.body.error.retryAfter <= 600);

  // The count lives with the issued codes, so a restart does not reset it.
  await s.restart();
  assert.equal((await ask()).status, 429);
  s.clock.offset += 600;
  assert.equal((await ask()).status, 202, 'the short window has passed');
  s.clock.offset += 600;
  const daily = await ask();
  assert.equal(daily.status, 429, 'three codes a day');
  assert.ok(daily.body.error.retryAfter > 600);
  s.clock.offset += day;
  assert.equal((await ask()).status, 202);
  // Mail to one address is bounded by the same counts, and the sink keeps only usable codes.
  assert.equal((await s.mail()).filter((m) => m.to === email).length, 1);
});

test('one client cannot flood codes or guesses across many addresses', async (t) => {
  const s = await stack(t, {
    rateLimits: {
      codeClient: { count: 3, seconds: 600 },
      verifyClient: { count: 4, seconds: 600 },
    },
  });
  for (let i = 0; i < 3; i += 1) {
    const sent = await s.call('POST', '/auth/code', { body: { email: `n${i}@example.invalid` } });
    assert.equal(sent.status, 202);
  }
  const windows = s.service.context.limiter.windows.size;
  for (let i = 3; i < 50; i += 1) {
    const sent = await s.call('POST', '/auth/code', { body: { email: `n${i}@example.invalid` } });
    assert.equal(sent.status, 429);
  }
  assert.equal(s.service.context.limiter.windows.size, windows, 'refused calls add no state');
  assert.equal((await s.mail()).length, 3);

  // Guesses: one answer for a wrong code, no code and an unknown address, then the client limit.
  const answers = [];
  for (const email of ['n0@example.invalid', 'n1@example.invalid', 'none@example.invalid']) {
    answers.push((await s.call('POST', '/auth/verify', { body: { email, code: '000000' } })).body);
  }
  assert.deepEqual(new Set(answers.map((a) => JSON.stringify(a))).size, 1);
  assert.equal(answers[0].error.code, 'code_invalid');
  await s.call('POST', '/auth/verify', { body: { email: 'n2@example.invalid', code: '000000' } });
  const blocked = await s.call('POST', '/auth/verify', {
    body: { email: 'n2@example.invalid', code: '123456' },
  });
  assert.equal(blocked.status, 429);
});

test('a code allows five guesses and a day allows a bounded number of codes', async (t) => {
  // With the defaults one address gets at most codeDay codes of five guesses each per day.
  const guessesPerDay = defaultRateLimits.codeDay.count * 5;
  assert.ok(guessesPerDay / 1_000_000 <= 1e-4, 'at most one chance in ten thousand a day');
  const s = await stack(t);
  const email = 'guess@example.invalid';
  await s.call('POST', '/auth/code', { body: { email } });
  const code = (await s.mail())[0]!.code;
  const wrong = code === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i += 1) {
    await s.call('POST', '/auth/verify', { body: { email, code: wrong } });
  }
  const spent = await s.call('POST', '/auth/verify', { body: { email, code } });
  assert.equal(spent.body.error.code, 'code_invalid');
  // The attempt count is in the database and survives a restart.
  await s.call('POST', '/auth/code', { body: { email } });
  const next = (await s.mail())[0]!.code;
  const other = next === '000000' ? '111111' : '000000';
  for (let i = 0; i < 4; i += 1) {
    await s.call('POST', '/auth/verify', { body: { email, code: other } });
  }
  await s.restart();
  await s.call('POST', '/auth/verify', { body: { email, code: other } });
  const after = await s.call('POST', '/auth/verify', { body: { email, code: next } });
  assert.equal(after.body.error.code, 'code_invalid');
});

test('username checks are limited per account and reveal only the username', async (t) => {
  const s = await stack(t, { rateLimits: { lookup: { count: 4, seconds: 600 } } });
  const ada = await s.person('ada');
  await s.person('bea');
  const found = await s.call('GET', '/users/bea', { session: ada.session });
  assert.deepEqual(found.body, { username: 'bea' });
  const missing = await s.call('GET', '/users/nobody', { session: ada.session });
  assert.deepEqual(missing.body.error.code, 'not_found');
  // A contact request answers whether the name exists, so it counts as a check.
  assert.equal(
    (await s.call('POST', '/contacts', { session: ada.session, body: { username: 'nobody2' } }))
      .status,
    404,
  );
  await s.call('GET', '/users/someone', { session: ada.session });
  const limited = await s.call('GET', '/users/bea', { session: ada.session });
  assert.equal(limited.status, 429);
  assert.equal((await s.call('GET', '/users/bea')).status, 401, 'no lookup without a session');

  // Picking a username answers "taken", which counts too.
  const { grant } = await s.signIn('cyn@example.invalid');
  const probes = [];
  for (const username of ['ada', 'bea', 'ada', 'bea', 'ada']) {
    probes.push((await s.call('POST', '/account', { body: { grant, username } })).status);
  }
  assert.deepEqual(probes, [409, 409, 409, 409, 429]);
  // Nothing about an account other than its username is ever returned.
  s.clock.offset += 600;
  const body = JSON.stringify((await s.call('GET', '/users/ada', { session: ada.session })).body);
  assert.equal(body.includes('example'), false);
});

test('declines hold repeat requests, a block survives withdrawal, and pairs are limited', async (t) => {
  const s = await stack(t, { rateLimits: { requestPair: { count: 3, seconds: day } } });
  const [ada, bea, cyn, dee, eve, fay] = (await Promise.all(
    ['ada', 'bea', 'cyn', 'dee', 'eve', 'fay'].map((name) => s.person(name)),
  )) as [Person, Person, Person, Person, Person, Person];
  const ask = (from: Person, to: string) =>
    s.call('POST', '/contacts', { session: from.session, body: { username: to } });
  const act = (who: Person, id: string, action: string) =>
    s.call('POST', `/contacts/${id}/${action}`, { session: who.session });

  // Declined: the requester is held for the hold period; the other person can still ask.
  const first = await ask(ada, 'bea');
  assert.equal(first.status, 201);
  assert.equal((await act(bea, first.body.conversationId, 'decline')).status, 204);
  const repeat = await ask(ada, 'bea');
  assert.equal(repeat.status, 403);
  assert.equal(repeat.body.error.code, 'forbidden');
  s.clock.offset += declineHoldSeconds;
  assert.equal((await ask(ada, 'bea')).status, 201, 'the hold expires');
  await act(ada, (await ask(ada, 'bea')).body.conversationId, 'cancel');

  // Blocked: repeats and withdrawals change nothing, and a decline keeps the block as a hold.
  const pending = await ask(cyn, 'dee');
  const id = pending.body.conversationId;
  assert.equal((await act(dee, id, 'block')).status, 200);
  const before = (await s.call('GET', '/contacts', { session: dee.session })).body;
  const again = await ask(cyn, 'dee');
  assert.equal(again.body.state, 'outgoing', 'the requester is not told about the block');
  assert.deepEqual((await s.call('GET', '/contacts', { session: dee.session })).body, before);
  // Withdrawing does not clear the block: the request quietly stays.
  assert.equal((await act(cyn, id, 'cancel')).status, 204);
  assert.deepEqual((await s.call('GET', '/contacts', { session: dee.session })).body, before);
  // Declining a blocked request turns the block into a hold without end.
  assert.equal((await act(dee, id, 'decline')).status, 204);
  s.clock.offset += 10 * declineHoldSeconds;
  const held = await ask(cyn, 'dee');
  assert.deepEqual(held.body, repeat.body, 'a block and a decline look the same');
  // The person who blocked can still reach out, which clears the hold.
  const reached = await ask(dee, 'cyn');
  assert.equal(reached.status, 201);
  assert.equal(reached.body.state, 'outgoing');

  // A crossing request does not accept one the other person blocked.
  const crossing = await ask(eve, 'fay');
  await act(eve, crossing.body.conversationId, 'block');
  const crossed = await ask(fay, 'eve');
  assert.equal(crossed.body.state, 'incoming');
  assert.equal(crossed.body.canMessage, false);

  // Request, withdraw, repeat: the pair limit stops the cycle.
  const statuses = [];
  for (let i = 0; i < 4; i += 1) {
    const asked = await ask(fay, 'ada');
    statuses.push(asked.status);
    if (asked.status === 201) await act(fay, asked.body.conversationId, 'cancel');
  }
  assert.deepEqual(statuses, [201, 201, 201, 429]);

  // A request carries no text: extra fields are ignored and never shown.
  const extra = await s.call('POST', '/contacts', {
    session: bea.session,
    body: { username: 'cyn', message: 'synthetic unsolicited text', displayName: 'ada' },
  });
  assert.equal(extra.status, 201);
  const seen = JSON.stringify((await s.call('GET', '/contacts', { session: cyn.session })).body);
  assert.equal(seen.includes('unsolicited'), false);
  assert.equal(seen.includes('example.invalid'), false);
  // Holds go with the account.
  const declined = await ask(fay, 'dee');
  await act(dee, declined.body.conversationId, 'decline');
  const holds = 'select count(*)::int as n from request_holds where requester = $1 or target = $1';
  assert.equal((await s.service.context.db.query(holds, [dee.accountId])).rows[0].n, 1);
  assert.equal((await s.call('DELETE', '/account', { session: dee.session })).status, 204);
  assert.equal((await s.service.context.db.query(holds, [dee.accountId])).rows[0].n, 0);
});

test('hostile HTTP: foreign hosts, cross-site bodies and oversized bodies are refused', async (t) => {
  const s = await stack(t);
  const raw = (headers: Record<string, string | number>, body = '') =>
    new Promise<{ status: number; body: string }>((done, failed) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: s.service.port,
          method: 'POST',
          path: '/api/auth/code',
          headers,
        },
        (res) => {
          let text = '';
          res.on('data', (chunk) => (text += chunk));
          res.on('end', () => done({ status: res.statusCode!, body: text }));
        },
      );
      req.on('error', failed);
      req.end(body);
    });
  const json = JSON.stringify({ email: 'x@example.invalid' });
  // A name that resolves to 127.0.0.1 must not make another site same-origin.
  const rebound = await raw(
    { host: 'rebound.example.invalid:' + s.service.port, 'content-type': 'application/json' },
    json,
  );
  assert.equal(rebound.status, 421);
  const mailPage = await new Promise<number>((done) =>
    httpRequest(
      {
        host: '127.0.0.1',
        port: s.service.port,
        path: '/dev/mail.json',
        headers: { host: 'evil.invalid' },
      },
      (res) => done(res.statusCode!),
    ).end(),
  );
  assert.equal(mailPage, 421);
  // A page on another site can post text/plain without a preflight. It is refused unread.
  const plain = await raw({ 'content-type': 'text/plain' }, json);
  assert.equal(plain.status, 400);
  assert.equal(JSON.parse(plain.body).error.code, 'invalid_request');
  const huge = await raw({ 'content-type': 'application/json', 'content-length': 10_000_000 });
  assert.equal(huge.status, 413);
  assert.equal(JSON.parse(huge.body).error.code, 'too_large');
  assert.deepEqual(await s.mail(), [], 'nothing was sent');
  const fine = await raw({ 'content-type': 'application/json; charset=utf-8' }, json);
  assert.equal(fine.status, 202);
});

test('limiter and mail sink memory stay bounded', () => {
  const clock = { offset: 0, now: () => 1_000_000 + clock.offset };
  const saved = Limiter.maxEntries;
  Limiter.maxEntries = 100;
  try {
    const limiter = new Limiter({ ...defaultRateLimits }, clock);
    for (let i = 0; i < 1000; i += 1) limiter.take('lookup', 'account-' + i);
    assert.ok(limiter.windows.size <= 100);
    // Expired windows go first, so live ones are kept while space allows.
    const fresh = new Limiter({ ...defaultRateLimits }, clock);
    fresh.take('codeDay', 'kept');
    fresh.take('codeDay', 'kept');
    for (let i = 0; i < 60; i += 1) fresh.take('lookup', 'old-' + i);
    clock.offset += defaultRateLimits.lookup.seconds;
    for (let i = 0; i < 60; i += 1) fresh.take('lookup', 'new-' + i);
    assert.equal(fresh.windows.get('codeDay|kept')?.count, 2);
    assert.ok(fresh.windows.size <= 100);
  } finally {
    Limiter.maxEntries = saved;
  }
  const sink = new MailSink();
  for (let i = 0; i < 500; i += 1)
    sink.deliver({ to: `m${i}@example.invalid`, code: '000000', at: i, purpose: 'sign-in' });
  assert.equal(sink.messages.length, 100);
  assert.equal(sink.messages[0]!.to, 'm499@example.invalid');
});
