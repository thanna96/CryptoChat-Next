/* global document, indexedDB, location, window */
// In-page side of the crypto check. Runs in one browser profile per synthetic person and
// exposes a small API that the Node driver calls. It talks to the in-memory relay over loopback.

const factory =
  globalThis.__cryptochatCreateCryptoPort ??
  (await (async () => {
    // Source mode: the adapter's TypeScript is served with types stripped.
    globalThis.process = { env: { EXPO_PUBLIC_CRYPTOCHAT_MODE: 'live' } };
    return (await import('/src/platform/crypto.web')).createCryptoPort;
  })());

const post = async (path, payload) => {
  const response = await fetch(new URL(path, location.origin), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!response.ok) throw new Error('Relay ' + path + ' answered ' + response.status);
  return response.json();
};

const port = factory();
let me;
let session;
const flows = new Map();
const changes = new Map();

function watch(flow) {
  if (flows.has(flow.id)) return;
  flows.set(flow.id, flow);
  changes.set(flow.id, 0);
  flow.subscribe(() => changes.set(flow.id, changes.get(flow.id) + 1));
}

const describe = (error) => ({
  error: error?.code ?? error?.name ?? 'Error',
  message: String(error?.message ?? error).slice(0, 200),
});

async function guard(task) {
  try {
    return { ok: await task() };
  } catch (error) {
    return describe(error);
  }
}

window.harness = {
  open: ({ userId, deviceId, storeName }) =>
    guard(async () => {
      me = { user: userId, device: deviceId };
      session = await port.open({
        userId,
        deviceId,
        storeName,
        send: (kind, body, route) => post('/__relay/request', { ...me, kind, body, route }),
      });
      session.onVerification(watch);
      return true;
    }),
  sync: () =>
    guard(async () => {
      const crypto = await post('/__relay/sync', me);
      await session.receiveSync(crypto);
      await new Promise((resolve) => setTimeout(resolve, 30));
      return crypto.toDevice.length + crypto.deviceListsChanged.length;
    }),
  peer: (userId) => guard(() => session.peer(userId)),
  request: (userId) =>
    guard(async () => {
      const flow = await session.requestVerification(userId);
      watch(flow);
      return flow.id;
    }),
  flows: () => [...flows.values()].map((flow) => flow.id),
  view: (id) => {
    const flow = flows.get(id);
    if (!flow) return null;
    return {
      id: flow.id,
      peerUserId: flow.peerUserId,
      incoming: flow.incoming,
      state: flow.state,
      emoji: flow.emoji ?? null,
      decimals: flow.decimals ?? null,
      cancelCode: flow.cancelCode ?? null,
      changes: changes.get(id),
    };
  },
  act: (id, action) => guard(() => flows.get(id)[action]()),
  encrypt: (roomId, peer, text) => guard(() => session.encrypt(roomId, peer, text)),
  decrypt: (envelope) => guard(() => session.decrypt(envelope)),
  close: () => guard(() => session?.close()),
  destroy: (storeName) => guard(() => port.destroy(storeName)),
  databases: () => guard(async () => (await indexedDB.databases()).map((db) => db.name).sort()),
};
document.body.dataset.ready = 'true';
