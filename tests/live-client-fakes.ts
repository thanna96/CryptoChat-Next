// Test-only fakes for the live client. The app never imports this file. The fake crypto port
// is not encryption: it only lets the engine run without the SDK or a service.
import type { Contact, SyncResponse } from '../packages/contracts/src/live.ts';
import type {
  CryptoPort,
  CryptoSession,
  PeerIdentity,
  Verification,
} from '../apps/client/src/live/crypto-port.ts';
import type { Kv, PendingWipe, Vault, VaultState } from '../apps/client/src/live/kv.ts';
import type { Pins } from '../apps/client/src/live/pins.ts';

export function memoryKv(): Kv & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  const copy = <T>(value: T): T => (value === undefined ? value : structuredClone(value));
  return {
    data,
    get: async <T>(key: string) => copy(data.get(key)) as T | undefined,
    set: async (key, value) => void data.set(key, copy(value)),
    delete: async (key) => void data.delete(key),
    entries: async <T>(prefix: string) =>
      [...data.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, value]): [string, T] => [key.slice(prefix.length), copy(value) as T]),
    clear: async () => data.clear(),
    scrub: async () => {},
  };
}

/** A vault without encryption, already open unless told otherwise. */
export function memoryVault(options: { state?: VaultState; passphrase?: string } = {}) {
  let state = options.state ?? 'open';
  let passphrase = options.passphrase ?? '';
  let storeName: string | null = 'cryptochat-i1';
  const created: string[] = [];
  return {
    created,
    state: () => state,
    create: async (next, name) => {
      passphrase = next;
      storeName = name;
      created.push(name);
      state = 'open';
    },
    unlock: async (attempt) => {
      if (attempt !== passphrase) return false;
      state = 'open';
      return true;
    },
    storeName: () => storeName,
    unprotected: () =>
      state === 'unprotected' ? { session: 'old-session', storeName: 'cryptochat-old' } : null,
    storeKey: () => new Uint8Array(32),
  } satisfies Vault & { created: string[] };
}

export function memoryWipe() {
  let value: PendingWipe | null = null;
  return {
    get: () => value,
    set: (next: PendingWipe) => void (value = next),
    clear: () => void (value = null),
  };
}

export type FakeCrypto = CryptoPort & {
  encrypted: string[];
  destroyed: string[];
  failDecrypt: Set<string>;
  /** Errors thrown by the next encrypt calls, in order. */
  failEncrypt: unknown[];
  peer: PeerIdentity;
  session: CryptoSession | null;
  /** The crypto state counter. Each encrypt and decrypt advances it. */
  generation: number;
  /** When set, `open()` runs the caller's state check first, as the web adapter does. */
  checkState: boolean;
  /** Errors thrown by the next decrypt calls, in order, after `failDecrypt`. */
  decryptErrors: unknown[];
};

export function fakeCrypto(): FakeCrypto {
  const port: FakeCrypto = {
    encrypted: [],
    destroyed: [],
    failDecrypt: new Set(),
    failEncrypt: [],
    peer: { known: true, verified: true, changed: false },
    session: null,
    generation: 0,
    checkState: false,
    decryptErrors: [],
    async open(options) {
      if (port.checkState) await options.checkState?.(port.generation);
      let counter = 0;
      const session: CryptoSession = {
        receiveSync: async () => {},
        peer: async () => port.peer,
        requestVerification: async () => {
          throw new Error('Not used here.');
        },
        onVerification: () => () => {},
        encrypt: async (_room, _peer, text) => {
          if (port.failEncrypt.length) throw port.failEncrypt.shift();
          port.encrypted.push(text);
          counter += 1;
          port.generation += 1;
          return { fake: counter, body: [...text].reverse().join('') };
        },
        decrypt: async ({ messageId, ciphertext }) => {
          if (port.failDecrypt.has(messageId)) throw new Error('Unknown session');
          if (port.decryptErrors.length) throw port.decryptErrors.shift();
          port.generation += 1;
          return [...(ciphertext as { body: string }).body].reverse().join('');
        },
        generation: () => port.generation,
        close: async () => {},
      };
      port.session = session;
      return session;
    },
    async destroy(storeName) {
      port.destroyed.push(storeName);
    },
  };
  return port;
}

export type Call = {
  method: string;
  path: string;
  body: unknown;
  headers?: Record<string, string>;
};
export type Reply = { status: number; body?: unknown } | 'network';
export type Handler = (call: Call) => Reply | Response | undefined;

/** A scripted fetch. Unhandled calls answer 404. Long-polls without a handler never answer. */
export function fakeFetch(handler: Handler) {
  const calls: Call[] = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const path = url.replace(/^.*?\/api/, '');
    const call = {
      method: init.method ?? 'GET',
      path,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
      headers: { ...(init.headers as Record<string, string> | undefined) },
    };
    calls.push(call);
    const reply = handler(call);
    if (reply === 'network') throw new TypeError('fetch failed');
    if (!reply) {
      if (path.startsWith('/sync?'))
        return new Promise((_resolve, reject) =>
          init.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
        );
      return new Response(JSON.stringify({ error: { code: 'not_found', message: 'x' } }), {
        status: 404,
      });
    }
    if (reply instanceof Response) return reply;
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), {
      status: reply.status,
    });
  };
  return { fetch, calls };
}

export function contact(overrides: Partial<Contact> = {}): Contact {
  return {
    conversationId: 'c1',
    roomId: '!c1:local',
    username: 'test_robin',
    cryptoUserId: '@robin:local',
    state: 'accepted',
    peerGeneration: 1,
    iVerified: true,
    theyVerified: true,
    canMessage: true,
    updatedAt: 1,
    ...overrides,
  };
}

export function syncResponse(overrides: Partial<SyncResponse> = {}): SyncResponse {
  return {
    next: 'cursor-1',
    serverTime: 0,
    crypto: {
      toDevice: [],
      deviceListsChanged: [],
      oneTimeKeyCounts: {},
      unusedFallbackKeyTypes: [],
    },
    // The local service returns the full contact list on every sync.
    contacts: [contact()],
    messages: [],
    updates: [],
    ...overrides,
  };
}

/** The pins after this browser verified these contacts itself. */
export function verifiedPins(...contacts: Contact[]): Pins {
  const listed = contacts.length ? contacts : [contact()];
  return Object.fromEntries(
    listed.map(({ conversationId, cryptoUserId, roomId, username }) => [
      conversationId,
      { cryptoUserId, roomId, username, verified: true, conflict: false },
    ]),
  );
}

export type { Verification };
