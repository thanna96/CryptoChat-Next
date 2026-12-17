// A fake SMTP server for tests. It speaks just enough SMTP for one client: greeting, EHLO,
// STARTTLS, AUTH, MAIL, RCPT, DATA and QUIT. It keeps what it receives in memory.
import { once } from 'node:events';
import { createServer, type Server, type Socket } from 'node:net';
import { TLSSocket, createServer as createTlsServer } from 'node:tls';
import type { AddressInfo } from 'node:net';

export type Received = { from: string; to: string[]; data: string; secure: boolean; auth: string };

export type FakeSmtp = {
  port: number;
  received: Received[];
  /** Every command line a client sent, for checking what was attempted. */
  commands: string[];
  close(): Promise<void>;
};

export type FakeSmtpOptions = {
  key: string;
  cert: string;
  /** `implicit` is TLS from the start. `starttls` offers an upgrade. `plain` offers none. */
  mode: 'implicit' | 'starttls' | 'plain';
  /** Refuses every recipient with a reply that quotes the address, as real servers do. */
  rejectRecipients?: boolean;
  /** Waits this long before the greeting. */
  greetingDelayMs?: number;
};

export async function fakeSmtp(options: FakeSmtpOptions): Promise<FakeSmtp> {
  const received: Received[] = [];
  const commands: string[] = [];
  const sockets = new Set<Socket>();

  function session(raw: Socket) {
    let socket: Socket = raw;
    let secure = options.mode === 'implicit';
    let buffer = '';
    let inData = false;
    let data = '';
    let auth = '';
    let loginStep = 0;
    let envelope: { from: string; to: string[] } = { from: '', to: [] };
    const say = (line: string) => socket.write(line + '\r\n');

    function onLine(line: string) {
      if (inData) {
        if (line === '.') {
          inData = false;
          received.push({ ...envelope, data, secure, auth });
          data = '';
          say('250 2.0.0 Queued');
        } else {
          data += (line.startsWith('..') ? line.slice(1) : line) + '\n';
        }
        return;
      }
      commands.push(line);
      if (loginStep === 1) {
        auth = Buffer.from(line, 'base64').toString();
        loginStep = 2;
        say('334 UGFzc3dvcmQ6');
        return;
      }
      if (loginStep === 2) {
        loginStep = 0;
        say('235 2.7.0 Accepted');
        return;
      }
      const verb = line.split(' ')[0]!.toUpperCase();
      if (verb === 'EHLO' || verb === 'HELO') {
        const lines = ['250-smtp.example.invalid'];
        if (options.mode === 'starttls' && !secure) lines.push('250-STARTTLS');
        if (secure) lines.push('250-AUTH PLAIN LOGIN');
        lines.push('250 8BITMIME');
        socket.write(lines.join('\r\n') + '\r\n');
      } else if (verb === 'STARTTLS' && options.mode === 'starttls' && !secure) {
        say('220 2.0.0 Ready');
        const plain = socket;
        plain.removeAllListeners('data');
        const upgraded = new TLSSocket(plain, {
          isServer: true,
          key: options.key,
          cert: options.cert,
        });
        socket = upgraded;
        secure = true;
        buffer = '';
        upgraded.on('data', onData);
        upgraded.on('error', () => undefined);
      } else if (verb === 'AUTH') {
        const [, method, initial] = line.split(' ');
        if (method?.toUpperCase() === 'PLAIN') {
          auth =
            Buffer.from(initial ?? '', 'base64')
              .toString()
              .split('\0')[1] ?? '';
          say('235 2.7.0 Accepted');
        } else {
          loginStep = 1;
          say('334 VXNlcm5hbWU6');
        }
      } else if (verb === 'MAIL') {
        envelope = { from: line.slice(10).replace(/[<>]/g, '').split(' ')[0]!, to: [] };
        say('250 2.1.0 OK');
      } else if (verb === 'RCPT') {
        const address = line.slice(8).replace(/[<>]/g, '').split(' ')[0]!;
        if (options.rejectRecipients) {
          say(`550 5.1.1 <${address}>: Recipient address rejected`);
        } else {
          envelope.to.push(address);
          say('250 2.1.5 OK');
        }
      } else if (verb === 'DATA') {
        inData = true;
        say('354 End data with <CR><LF>.<CR><LF>');
      } else if (verb === 'RSET' || verb === 'NOOP') {
        envelope = { from: '', to: [] };
        say('250 2.0.0 OK');
      } else if (verb === 'QUIT') {
        say('221 2.0.0 Bye');
        socket.end();
      } else {
        say('502 5.5.2 Command not recognized');
      }
    }

    function onData(chunk: Buffer) {
      buffer += chunk.toString('utf8');
      let index: number;
      while ((index = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        onLine(line);
      }
    }

    raw.on('data', onData);
    raw.on('error', () => undefined);
    setTimeout(() => {
      if (!raw.destroyed) say('220 smtp.example.invalid ESMTP');
    }, options.greetingDelayMs ?? 0);
  }

  const server: Server =
    options.mode === 'implicit'
      ? createTlsServer({ key: options.key, cert: options.cert }, (socket) => {
          sockets.add(socket);
          socket.on('close', () => sockets.delete(socket));
          session(socket);
        })
      : createServer((socket) => {
          sockets.add(socket);
          socket.on('close', () => sockets.delete(socket));
          session(socket);
        });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: (server.address() as AddressInfo).port,
    received,
    commands,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

/** Waits until `check` holds, polling every 20 ms, or fails after `ms`. */
export async function until(check: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('Timed out waiting.');
    await new Promise((done) => setTimeout(done, 20));
  }
}
