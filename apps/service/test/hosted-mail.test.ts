import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hosted } from './hosted.ts';
import { until } from './smtp.ts';

const allowedHeaders = new Set([
  'from',
  'to',
  'subject',
  'message-id',
  'date',
  'mime-version',
  'content-type',
  'content-transfer-encoding',
  'auto-submitted',
]);

function parse(data: string) {
  const [head = '', ...rest] = data.split('\n\n');
  const headers = new Map<string, string>();
  for (const line of head.replace(/\n[ \t]+/g, ' ').split('\n')) {
    const index = line.indexOf(':');
    headers.set(line.slice(0, index).toLowerCase(), line.slice(index + 1).trim());
  }
  return { headers, body: rest.join('\n\n') };
}

test('a listed address gets a plain-text code over TLS and nothing else', async (t) => {
  const h = await hosted(t, { allowlist: ['ada_mail@example.invalid'] });
  const ada = await h.signIn('ada_mail@example.invalid', 'ada_mail');
  const mail = h.smtp.received.at(-1)!;
  assert.equal(mail.secure, true);
  assert.equal(mail.auth, 'synthetic-user');
  assert.deepEqual(mail.to, ['ada_mail@example.invalid']);
  assert.equal(mail.from, 'sign-in@example.invalid');
  const { headers, body } = parse(mail.data);
  for (const name of headers.keys())
    assert.ok(allowedHeaders.has(name), 'unexpected header ' + name);
  assert.match(headers.get('content-type')!, /^text\/plain/);
  assert.equal(headers.get('content-transfer-encoding'), '7bit');
  assert.equal(headers.get('auto-submitted'), 'auto-generated');
  assert.doesNotMatch(headers.get('subject')!, /\d{6}/, 'the subject never carries the code');
  assert.match(body, new RegExp(`sign-in code is ${ada.code}\\n`));
  assert.doesNotMatch(body, /https?:|www\.|<[a-z]|ada_mail/i, 'no link, markup or username');
  assert.match(body, /test build/);
  assert.match(body, /not been independently reviewed/);
  assert.equal(body.match(/\d{6}/g)?.length, 1, 'the code appears once');
  assert.deepEqual(h.logs, []);
});

test('an address not on the list gets the same answer, no mail and no way in', async (t) => {
  const h = await hosted(t, { allowlist: ['listed@example.invalid'] });
  const ask = (email: string) => h.call('POST', '/api/auth/code', { body: { email } });
  const listed = await ask('listed@example.invalid');
  const unlisted = await ask('unlisted@example.invalid');
  assert.equal(unlisted.status, listed.status);
  assert.deepEqual(unlisted.body, listed.body);
  const shape = (headers: Headers) =>
    [...headers.entries()]
      .filter(([name]) => name !== 'date')
      .map(([name, value]) => `${name}: ${value}`);
  assert.deepEqual(shape(unlisted.headers), shape(listed.headers));
  await h.mailedCode('listed@example.invalid');
  await new Promise((done) => setTimeout(done, 200));
  assert.equal(h.smtp.received.length, 1, 'nothing was sent to the unlisted address');

  // The same rows and limits apply, so the database shows no difference either.
  const { rows } = await h.service.context.db.query<{ n: number }>(
    'select count(*)::int as n from sign_in_codes',
  );
  assert.equal(rows[0]!.n, 2);
  for (let i = 0; i < 4; i += 1) assert.equal((await ask('unlisted@example.invalid')).status, 202);
  assert.equal((await ask('unlisted@example.invalid')).status, 429, 'same per-address limit');

  // Guessing cannot sign the unlisted address in: its code is one nobody holds.
  for (const code of ['000000', '123456']) {
    const verify = await h.call('POST', '/api/auth/verify', {
      body: { email: 'unlisted@example.invalid', code },
    });
    assert.equal(verify.body.error.code, 'code_invalid');
  }

  // A code issued while listed stops working once the address is taken off the list.
  const code = await h.mailedCode('listed@example.invalid');
  h.service.context.signIn = { open: false, allowlist: new Set() };
  const late = await h.call('POST', '/api/auth/verify', {
    body: { email: 'listed@example.invalid', code },
  });
  assert.equal(late.body.error.code, 'code_invalid');
});

test('a slow mail server does not slow or change the answer', async (t) => {
  const h = await hosted(t, {
    allowlist: ['slow@example.invalid'],
    smtp: { greetingDelayMs: 2500 },
  });
  const started = Date.now();
  const response = await h.call('POST', '/api/auth/code', {
    body: { email: 'slow@example.invalid' },
  });
  assert.equal(response.status, 202);
  assert.ok(Date.now() - started < 1500, 'answered before the mail server greeted');
  await until(() => h.smtp.received.length === 1, 8000);
});

test('a refused recipient or a dead server reveals nothing and crashes nothing', async (t) => {
  const h = await hosted(t, {
    allowlist: ['refused@example.invalid'],
    smtp: { rejectRecipients: true },
  });
  const response = await h.call('POST', '/api/auth/code', {
    body: { email: 'refused@example.invalid' },
  });
  assert.equal(response.status, 202);
  assert.deepEqual(response.body, {});
  await until(() => h.logs.length > 0);
  assert.deepEqual(h.logs, ['Sign-in mail failed: EENVELOPE 550']);
  const codes = await h.service.context.db.query('select 1 from sign_in_codes');
  assert.equal(codes.rowCount, 1);

  await h.smtp.close();
  const down = await h.call('POST', '/api/auth/code', {
    body: { email: 'refused@example.invalid' },
  });
  assert.equal(down.status, 202);
  await until(() => h.logs.length > 1);
  assert.match(h.logs[1]!, /^Sign-in mail failed: E[A-Z]+$/);
  for (const line of h.logs) assert.doesNotMatch(line, /refused@|example\.invalid|\d{6}/);
  assert.equal((await h.call('GET', '/api/health')).status, 200, 'still serving');
});

test('STARTTLS is used when offered and required when configured', async (t) => {
  const h = await hosted(t, { allowlist: ['upgrade@example.invalid'], smtp: { mode: 'starttls' } });
  await h.signIn('upgrade@example.invalid', 'upgrade_user');
  assert.equal(h.smtp.received.at(-1)!.secure, true);
  assert.ok(h.smtp.commands.includes('STARTTLS'));
});

test('a server without TLS is sent nothing', async (t) => {
  const h = await hosted(t, { allowlist: ['plain@example.invalid'], smtp: { mode: 'plain' } });
  const response = await h.call('POST', '/api/auth/code', {
    body: { email: 'plain@example.invalid' },
  });
  assert.equal(response.status, 202);
  await until(() => h.logs.length > 0);
  assert.match(h.logs[0]!, /^Sign-in mail failed: /);
  assert.equal(h.smtp.received.length, 0);
  assert.ok(
    !h.smtp.commands.some((line) => /^(MAIL|RCPT|AUTH)/i.test(line)),
    'no envelope or password in clear',
  );
});

test('an address the mail library would read as another mailbox is refused and nothing is sent', async (t) => {
  const h = await hosted(t, { open: true });
  const ask = (email: unknown) => h.call('POST', '/api/auth/code', { body: { email } });
  const refused = [
    // Each of these named `bea_list@example.invalid` to the mail library before this check.
    '1,bea_list@example.invalid',
    '2;bea_list@example.invalid',
    '<bea_list@example.invalid>',
    'x<bea_list@example.invalid>',
    '(x)bea_list@example.invalid',
    'x:bea_list@example.invalid;',
    'bea_list@example.invalid,',
    'bea_list@example.invalid(x)',
    'x\\,bea_list@example.invalid',
    // A quoted part is dropped from the mailbox name, and a literal is no domain.
    '"x"bea_list@example.invalid',
    'bea_list@[192.0.2.1]',
    // One mailbox to a mail server that ignores the root dot, and no address at all.
    'bea_list@example.invalid.',
    'bea_list@example..invalid',
    'bea_list@.example.invalid',
    '.bea_list@example.invalid',
    'bea_list.@example.invalid',
    'bea..list@example.invalid',
    // White space and control characters, inside the address.
    'bea list@example.invalid',
    'bea\tlist@example.invalid',
    'bea\u00a0list@example.invalid',
    'bea\u0001list@example.invalid',
    'bea\u007flist@example.invalid',
    'bea_list@example.invalid\r\nx',
    'bea_list@example@example.invalid',
  ];
  for (const email of refused) {
    const answer = await ask(email);
    assert.equal(answer.status, 400, JSON.stringify(email));
    assert.equal(answer.body.error.code, 'invalid_request', JSON.stringify(email));
  }
  const { rows } = await h.service.context.db.query<{ n: number }>(
    'select count(*)::int as n from sign_in_codes',
  );
  assert.equal(rows[0]!.n, 0, 'no code was issued');

  // Every spelling that is accepted reaches the mail server as that one mailbox, letter for letter.
  // These also show the mail server was listening while the spellings above were refused.
  const accepted = [
    'bea_list@example.invalid',
    "bea.o'list+tag@example.invalid",
    'bea!#$%&*/=?^`{|}~-list@sub.example.invalid',
  ];
  for (const email of accepted) assert.equal((await ask(email)).status, 202, email);
  assert.equal((await ask('  BEA_List@Example.INVALID ')).status, 202, 'trimmed and lower case');
  await until(() => h.smtp.received.length === accepted.length + 1);
  await new Promise((done) => setTimeout(done, 200));
  assert.deepEqual(
    h.smtp.received.map((mail) => mail.to).sort(),
    [...accepted, 'bea_list@example.invalid'].map((email) => [email]).sort(),
  );
  assert.deepEqual(h.logs, []);
});
