/* global document, indexedDB, location, window */
// In-page side of the live check. Runs in one browser profile per synthetic person. It drives
// the web crypto adapter with `send` wired to the real service's `/api/crypto/*` endpoints and
// sync driven by the real `GET /api/sync`. The Node driver calls `window.harness`.

const factory =
  globalThis.__cryptochatCreateCryptoPort ??
  (await (async () => {
    // Source mode: the adapter's TypeScript is served with its types stripped.
    globalThis.process = { env: { EXPO_PUBLIC_CRYPTOCHAT_MODE: 'live' } };
    return (await import('/src/platform/crypto.web')).createCryptoPort;
  })());

const paths = {
  keys_upload: ['POST', '/crypto/keys/upload'],
  keys_query: ['POST', '/crypto/keys/query'],
  keys_claim: ['POST', '/crypto/keys/claim'],
  signatures_upload: ['POST', '/crypto/keys/signatures/upload'],
  signing_keys_upload: ['POST', '/crypto/keys/device_signing/upload'],
};

class ApiError extends Error {
  constructor(status, body) {
    super('Service answered ' + status + ' ' + (body?.error?.code ?? ''));
    this.status = status;
    this.code = body?.error?.code ?? 'http_' + status;
  }
}

const state = {
  session: null,
  cursor: null,
  crypto: null,
  flows: new Map(),
  changes: new Map(),
  inbox: new Map(),
  updates: new Map(),
  contacts: [],
  me: null,
  sent: [],
  poll: null,
  received: [],
  // The rollback check: a run per page load and the crypto counter once the adapter read it.
  // This harness has no app store, so its app counter stays 0.
  run: crypto.randomUUID(),
  generation: null,
};

function stateValue() {
  const generation = state.crypto?.generation() ?? state.generation;
  return generation === null ? null : `${state.run}:${generation}:0`;
}

async function api(method, path, body, { signal } = {}) {
  const headers = { authorization: 'Bearer ' + state.session };
  const reported = stateValue();
  if (reported) headers['x-cryptochat-state'] = reported;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(new URL('/api' + path, location.origin), {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  const text = await response.text();
  const parsed = text ? JSON.parse(text) : null;
  if (!response.ok) throw new ApiError(response.status, parsed);
  return parsed;
}

const send = async (kind, body, route) => {
  state.sent.push(kind);
  if (kind === 'to_device') {
    return api(
      'PUT',
      '/crypto/sendToDevice/' +
        encodeURIComponent(route.eventType) +
        '/' +
        encodeURIComponent(route.txnId),
      { body },
    );
  }
  const [method, path] = paths[kind];
  return api(method, path, { body });
};

function watch(flow) {
  if (state.flows.has(flow.id)) return;
  state.flows.set(flow.id, flow);
  state.changes.set(flow.id, 0);
  flow.subscribe(() => state.changes.set(flow.id, state.changes.get(flow.id) + 1));
}

const describe = (error) => ({
  error: error?.code ?? error?.name ?? 'Error',
  status: error?.status,
  message: String(error?.message ?? error).slice(0, 300),
});

async function guard(task) {
  try {
    return { ok: await task() };
  } catch (error) {
    return describe(error);
  }
}

function take(response) {
  for (const envelope of response.messages) state.inbox.set(envelope.messageId, envelope);
  for (const update of response.updates) state.updates.set(update.messageId, update);
  state.contacts = response.contacts;
  if (response.me) state.me = response.me;
}

const port = factory();

window.harness = {
  open: ({ userId, deviceId, storeName, session }) =>
    guard(async () => {
      state.session = session;
      state.cursor = null;
      state.crypto = await port.open({
        userId,
        deviceId,
        storeName,
        // The app derives this from the person's passphrase. The check uses a fixed one.
        storeKey: new Uint8Array(32).fill(7),
        send,
        checkState: async (generation) => {
          state.generation = generation;
          await api('GET', '/me');
        },
      });
      state.crypto.onVerification(watch);
      return true;
    }),
  sync: (wait = 0) =>
    guard(async () => {
      const query = state.cursor === null ? '' : '?since=' + state.cursor + '&wait=' + wait;
      const response = await api('GET', '/sync' + query);
      for (const event of response.crypto.toDevice) {
        state.received.push(event.type + ' ' + (event.content?.algorithm ?? ''));
      }
      await state.crypto.receiveSync(response.crypto);
      state.cursor = response.next;
      take(response);
      await new Promise((resolve) => setTimeout(resolve, 30));
      return {
        moved: response.crypto.toDevice.length + response.crypto.deviceListsChanged.length,
        messages: response.messages.length,
        updates: response.updates.length,
        next: response.next,
      };
    }),
  // Starts a long-poll and keeps its outcome for `pollResult`.
  longPoll: (wait) => {
    const query = '?since=' + state.cursor + '&wait=' + wait;
    state.poll = guard(() => api('GET', '/sync' + query));
    return true;
  },
  pollResult: () => state.poll,
  api: (method, path, body) => guard(() => api(method, path, body)),
  inbox: () => [...state.inbox.values()],
  updates: () => [...state.updates.values()],
  contacts: () => state.contacts,
  me: () => state.me,
  sentKinds: () => [...new Set(state.sent)],
  received: () => state.received,
  peer: (userId) => guard(() => state.crypto.peer(userId)),
  request: (userId) =>
    guard(async () => {
      const flow = await state.crypto.requestVerification(userId);
      watch(flow);
      return flow.id;
    }),
  flows: () => [...state.flows.values()].map((flow) => flow.id),
  view: (id) => {
    const flow = state.flows.get(id);
    if (!flow) return null;
    return {
      id: flow.id,
      peerUserId: flow.peerUserId,
      incoming: flow.incoming,
      state: flow.state,
      emoji: flow.emoji ?? null,
      decimals: flow.decimals ?? null,
      cancelCode: flow.cancelCode ?? null,
      changes: state.changes.get(id),
    };
  },
  act: (id, action) => guard(() => state.flows.get(id)[action]()),
  encrypt: (roomId, peer, text, messageId) =>
    guard(() => state.crypto.encrypt(roomId, peer, text, messageId)),
  decrypt: (envelope) => guard(() => state.crypto.decrypt(envelope)),
  close: () => guard(() => state.crypto?.close()),
  destroy: (storeName) => guard(() => port.destroy(storeName)),
  databases: () => guard(async () => (await indexedDB.databases()).map((db) => db.name).sort()),
};
document.body.dataset.ready = 'true';
