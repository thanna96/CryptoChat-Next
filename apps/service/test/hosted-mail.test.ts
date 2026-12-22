import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTransport } from 'nodemailer';
import { normalizeEmail } from '../src/accounts.ts';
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

test('a sign-up request gets its own mail, the same answer and a code that works either way', async (t) => {
  const h = await hosted(t, { allowlist: ['ada_mail@example.invalid', 'bea@example.invalid'] });
  await h.signIn('ada_mail@example.invalid', 'ada_mail');
  const ask = (email: string, purpose?: unknown) =>
    h.call('POST', '/api/auth/code', { body: { email, purpose } });
  const plain = await ask('bea@example.invalid');
  await until(() => h.smtp.received.length === 2);
  const texts: string[] = [];
  // One address has an account and one does not. Neither the answer nor the mail tells them apart.
  for (const email of ['ada_mail@example.invalid', 'bea@example.invalid']) {
    const asked = await ask(email, 'sign-up');
    assert.equal(asked.status, plain.status);
    assert.deepEqual(asked.body, plain.body);
    await until(() => h.smtp.received.length === 3 + texts.length);
    const { headers, body } = parse(h.smtp.received.at(-1)!.data);
    assert.equal(headers.get('subject'), 'Finish signing up for CryptoChat');
    assert.equal(headers.get('content-transfer-encoding'), '7bit');
    for (const name of headers.keys()) assert.ok(allowedHeaders.has(name), name);
    assert.doesNotMatch(body, /https?:|www\.|<[a-z]|ada_mail/i, 'no link, markup or username');
    assert.match(body, /test build/);
    const code = /sign-up code is (\d{6})\n/.exec(body)![1]!;
    texts.push(body.replace(code, 'CODE'));
    const verified = await h.call('POST', '/api/auth/verify', { body: { email, code } });
    assert.equal(verified.status, 200);
    assert.equal(Boolean(verified.body.account), email.startsWith('ada'));
  }
  assert.equal(texts[0], texts[1]);
  // The purpose is one of two words. Anything else sends nothing.
  for (const purpose of ['', 'SIGN-UP', 1, null, {}, ['sign-up'], 'x\r\nBcc: eve@example.invalid'])
    assert.equal((await ask('bea@example.invalid', purpose)).status, 400);
  await new Promise((done) => setTimeout(done, 200));
  assert.equal(h.smtp.received.length, 4);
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
    // The library drops a soft hyphen, a zero-width space and a variation selector from a domain,
    // and maps full-width letters and dots to plain ones, so each of these named it too.
    'bea_list@exa\u00admple.invalid',
    'bea_list@example.invalid\u200b',
    'bea_list@example\ufe0f.invalid',
    'bea_list@\uff45\uff58\uff41\uff4d\uff50\uff4c\uff45.invalid',
    'bea_list@example\u3002invalid',
    // A quoted part is dropped from the mailbox name, and a literal is no domain.
    '"x"bea_list@example.invalid',
    'bea_list@[192.0.2.1]',
    // One mailbox to a mail server that ignores the root dot, and no address at all.
    'bea_list@example.invalid.',
    'bea_list@example.invalid\uff0e',
    'bea_list@example..invalid',
    'bea_list@.example.invalid',
    '.bea_list@example.invalid',
    'bea_list.@example.invalid',
    'bea..list@example.invalid',
    // The library rewrites a number-like host as an IPv4 address.
    'bea_list@127.1',
    'bea_list@0x7f.1',
    'bea_list@192.0.2.1',
    // Characters the library turns into list syntax or sends as raw bytes outside ASCII.
    'bea_list@example.invalid\uff0cmal.example.invalid',
    'bea_list@a.b\uff1bc.invalid',
    'bea_list@\u2474.example.invalid',
    'b\u00eba_list@example.invalid',
    'bea_list@caf\u00e9.invalid',
    'bea\u200b_list@example.invalid',
    'bea\u0085_list@example.invalid',
    'bea\u202e_list@example.invalid',
    'bea\ud800_list@example.invalid',
    // White space, control characters and names that are too long, inside the address.
    'bea\u0001list@example.invalid',
    'bea\u007flist@example.invalid',
    'bea_list@exam_ple.invalid',
    'bea_list@-example.invalid',
    'bea_list@example-.invalid',
    'b'.repeat(65) + '@example.invalid',
    'bea_list@' + 'e'.repeat(64) + '.invalid',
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
    'bea_list@xn--caf-dma.invalid',
    'bea_list@1.2-3.example4.invalid',
  ];
  for (const email of accepted) assert.equal((await ask(email)).status, 202, email);
  assert.equal((await ask('  BEA_List@Example.INVALID ')).status, 202, 'trimmed and lower case');
  await until(() => h.smtp.received.length === accepted.length + 1);
  await new Promise((done) => setTimeout(done, 200));
  assert.deepEqual(
    h.smtp.received.map((mail) => mail.to).sort(),
    [...accepted, 'bea_list@example.invalid'].map((email) => [email]).sort(),
  );
  for (const mail of h.smtp.received) {
    assert.equal(parse(mail.data).headers.get('to'), mail.to[0], 'the header names it too');
  }

  // The mailer itself never splits what it is given: were a list to get past the check, the
  // listed mailbox would still get nothing.
  h.service.context.mailer!.post({
    to: '1,bea_list@example.invalid',
    code: '000000',
    at: 0,
    purpose: 'sign-in',
  });
  await until(() => h.smtp.received.length === accepted.length + 2);
  assert.deepEqual(h.smtp.received.at(-1)!.to, ['"1,bea_list"@example.invalid']);
  assert.deepEqual(h.logs, []);
});

test('an accepted address is plain ASCII and is the mailbox the library addresses', async () => {
  const accepts = (raw: string) => {
    try {
      return normalizeEmail(raw);
    } catch {
      return null;
    }
  };
  // Outside letters and digits, only the punctuation of an address passes, and in the local part
  // alone. Nothing beyond ASCII passes anywhere, whatever the library would make of it.
  const punctuation = new Set("!#$%&'*+/=?^_`{|}~-.");
  for (let point = 0; point <= 0x10ffff; point += 1) {
    const char = String.fromCodePoint(point);
    if (/^[0-9a-z]$/i.test(char)) continue;
    const local = accepts(`be${char}a@example.invalid`);
    const domain = accepts(`bea@exa${char}mple.invalid`);
    const label = `U+${point.toString(16)}`;
    // The Kelvin sign is the one character outside ASCII whose lower case is an ASCII letter.
    if (point === 0x212a) {
      assert.equal(local, 'beka@example.invalid');
      assert.equal(domain, 'bea@exakmple.invalid');
    } else {
      assert.equal(local !== null, punctuation.has(char), `${label} in the local part`);
      assert.equal(domain !== null, char === '-' || char === '.', `${label} in the domain`);
    }
  }

  // Invented addresses from the accepted alphabet, weighted toward dots, hyphens, digits and
  // `xn--` labels: whatever passes is what the library puts in the envelope and the header.
  const transport = createTransport({ streamTransport: true, buffer: true });
  let seed = 20261218;
  const next = (below: number) => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return (seed >>> 8) % below;
  };
  const word = (alphabet: string, length: number) =>
    Array.from({ length }, () => alphabet[next(alphabet.length)]).join('');
  let passed = 0;
  for (let round = 0; round < 20000; round += 1) {
    let host = word('abxnz0129--..', 3 + next(14));
    if (next(4) === 0) host = 'xn--' + host;
    if (next(5) === 0) host += '.xn--' + word('abz019-', 3);
    const name = word("abcxyz0189!#$%&'*+/=?^_`{|}~-..", 1 + next(8));
    const email = accepts(`${name}@${host}`);
    if (!email) continue;
    passed += 1;
    const info = await transport.sendMail({
      from: 'CryptoChat <sign-in@example.invalid>',
      to: { name: '', address: email },
      subject: 'synthetic',
      text: 'synthetic',
    });
    assert.deepEqual(info.envelope.to, [email]);
    assert.equal(/^To: (.*)$/m.exec(String(info.message))?.[1], email);
  }
  assert.ok(passed > 1000, `only ${passed} invented addresses passed the check`);
});
