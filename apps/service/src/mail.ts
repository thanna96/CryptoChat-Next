import { isIP } from 'node:net';
import { createTransport } from 'nodemailer';
import { limits, type CodePurpose } from '@cryptochat/contracts/live';
import type { MailMessage, MailSink } from './context.ts';

/**
 * Where sign-in codes go. `post` never throws and never waits for delivery, so neither a slow
 * nor a failing transport changes the answer or the timing of a code request.
 */
export type Mailer = {
  post(message: MailMessage): void;
  /** Waits briefly for mail in flight, then closes the transport. */
  close(): Promise<void>;
};

/** The development sink: `/dev/mail` shows what it holds. Nothing leaves the process. */
export function sinkMailer(sink: MailSink): Mailer {
  return {
    post(message) {
      // The development page keeps an address only while one of its codes can still be used.
      const kept = sink.messages.filter((m) => m.at + limits.codeSeconds >= message.at);
      sink.messages.splice(0, sink.messages.length, ...kept);
      sink.deliver(message);
    },
    async close() {},
  };
}

export type SmtpOptions = {
  host: string;
  port: number;
  /** `implicit` opens TLS at once (usually port 465). `starttls` must upgrade or it sends nothing. */
  tls: 'implicit' | 'starttls';
  user?: string;
  password?: string;
  /** The sender, such as `CryptoChat <sign-in@example.invalid>`. */
  from: string;
  /** Extra certificate authorities in PEM, for a relay with a private CA. */
  ca?: string;
};

/** The subject never carries the code, so a lock screen preview does not show it. */
export const mailSubjects = {
  'sign-in': 'Your CryptoChat sign-in code',
  'sign-up': 'Finish signing up for CryptoChat',
} as const satisfies Record<CodePurpose, string>;

/**
 * The whole message: the code, how long it lasts and what the build is. Plain text, no link, no
 * image and nothing about the reader's contacts or activity. A sign-up message also says what
 * comes next. It cannot say whether the address already has an account, so it covers both.
 */
export function mailText(code: string, purpose: CodePurpose, backup?: string) {
  // Short ASCII lines, so the message goes out as plain 7-bit text without any encoding.
  const lifetime = `It works once, for ${limits.codeSeconds / 60} minutes.`;
  const opening =
    purpose === 'sign-up'
      ? [
          'Welcome to CryptoChat.',
          '',
          `Your CryptoChat sign-up code is ${code}`,
          '',
          'Enter it on the page where you signed up.',
          lifetime,
          '',
          'Next, you pick a username and a passphrase.',
          'Keep the passphrase safe. Nobody can reset it.',
          'If you already have an account, the code signs you in.',
          '',
        ]
      : [`Your CryptoChat sign-in code is ${code}`, '', lifetime];
  return [
    ...opening,
    ...(backup
      ? [
          ...(purpose === 'sign-up' ? [] : ['']),
          'Many codes were requested or guessed for this address.',
          'If codes stop arriving or working, enter this backup code:',
          '',
          backup,
          '',
          `It works once, for ${limits.backupCodeSeconds / 3600} hours, unless you sign in first.`,
          '',
        ]
      : []),
    'If you did not ask for it, ignore this message.',
    '',
    'CryptoChat is a test build.',
    'Its security has not been independently reviewed.',
    '',
  ].join('\n');
}

/** Codes waiting to go out. Past this the newest are dropped, so a flood cannot grow memory. */
export const smtpQueueLimit = 100;
/** Messages sent at once. */
export const smtpParallel = 2;

/**
 * SMTP with TLS required: a server that cannot do TLS, or whose certificate does not verify, gets
 * nothing. A failure logs only an error code. SMTP replies can quote the recipient, so their text
 * never reaches the log, and the caller learns nothing either way.
 */
export function smtpMailer(options: SmtpOptions, log: (line: string) => void): Mailer {
  const transport = createTransport({
    host: options.host,
    port: options.port,
    secure: options.tls === 'implicit',
    requireTLS: options.tls === 'starttls',
    ignoreTLS: false,
    auth: options.user ? { user: options.user, pass: options.password ?? '' } : undefined,
    tls: {
      minVersion: 'TLSv1.2',
      rejectUnauthorized: true,
      // Names only: TLS server names cannot be IP addresses, which verify by the address itself.
      ...(isIP(options.host) ? {} : { servername: options.host }),
      ...(options.ca ? { ca: options.ca } : {}),
    },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
    disableFileAccess: true,
    disableUrlAccess: true,
    logger: false,
    debug: false,
  });
  const queue: MailMessage[] = [];
  const running = new Set<Promise<void>>();

  function pump() {
    while (running.size < smtpParallel && queue.length) {
      const message = queue.shift()!;
      const work = transport
        .sendMail({
          from: options.from,
          // As one mailbox, never as a list for the library to split.
          to: { name: '', address: message.to },
          subject: mailSubjects[message.purpose],
          text: mailText(message.code, message.purpose, message.backup),
          headers: { 'Auto-Submitted': 'auto-generated' },
          disableFileAccess: true,
          disableUrlAccess: true,
        })
        .then(
          () => undefined,
          (error: { code?: unknown; responseCode?: unknown }) => {
            const code = typeof error?.code === 'string' ? error.code : 'unknown';
            const status = typeof error?.responseCode === 'number' ? ` ${error.responseCode}` : '';
            log(`Sign-in mail failed: ${code}${status}`);
          },
        )
        .finally(() => {
          running.delete(work);
          pump();
        });
      running.add(work);
    }
  }

  return {
    post(message) {
      if (queue.length >= smtpQueueLimit) {
        log('Sign-in mail dropped: the queue is full.');
        return;
      }
      queue.push(message);
      pump();
    },
    async close() {
      queue.length = 0;
      const wait = new Promise<void>((done) => setTimeout(done, 5000).unref());
      await Promise.race([Promise.allSettled([...running]), wait]);
      transport.close();
    },
  };
}

const escape = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The development mail page. Loopback only. Codes appear here and nowhere else. */
export function mailPage(messages: MailMessage[]) {
  const rows = messages
    .map(
      (m) =>
        `<tr><td>${escape(new Date(m.at * 1000).toISOString().replace('T', ' ').slice(0, 19))}</td>` +
        `<td>${escape(m.to)}</td><td>${m.purpose === 'sign-up' ? 'Sign up' : 'Sign in'}</td><td><span class="code">${escape(m.code)}</span>${m.backup ? `<br>Backup code ${escape(m.backup)}` : ''}</td></tr>`,
    )
    .join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="5">
<title>Development mail</title>
<style>
body { font-family: system-ui, sans-serif; max-width: 44rem; margin: 2rem auto; padding: 0 1rem; }
table { border-collapse: collapse; width: 100%; } td, th { text-align: left; padding: .5rem; border-bottom: 1px solid #ccc; }
.code { font: 600 1.25rem ui-monospace, monospace; letter-spacing: .1em; }
</style></head><body>
<h1>Development mail</h1>
<p>Sign-in codes for this local build. Nothing is sent. The page refreshes every five seconds.</p>
${messages.length ? `<table><thead><tr><th>Time (UTC)</th><th>To</th><th>For</th><th>Code</th></tr></thead><tbody>${rows}</tbody></table>` : '<p>No messages yet.</p>'}
</body></html>`;
}
