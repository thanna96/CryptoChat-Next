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
/** How the contact looked when this page asked at the moment a comparison was done. */
const atDone = new Map();

function watch(flow) {
  if (flows.has(flow.id)) return;
  flows.set(flow.id, flow);
  changes.set(flow.id, 0);
  flow.subscribe(() => {
    changes.set(flow.id, changes.get(flow.id) + 1);
    if (flow.state === 'done' && !atDone.has(flow.id)) {
      atDone.set(flow.id, null);
      void session.peer(flow.peerUserId).then((peer) => atDone.set(flow.id, peer));
    }
  });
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

// The driver stands in for the service's rollback check: it keeps the highest crypto counter
// reported for each store and refuses a lower one at open.
const report = (generation, open) => post('/__relay/state', { store: me.store, generation, open });
const reported = async (task) => {
  const value = await task();
  if (me.check) await report(session.generation(), false);
  return value;
};

const request = (r) =>
  new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
const committed = (tx) =>
  new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error);
  });

/** Every record of one existing database, by object store, with keys. */
async function dump(name) {
  const db = await request(indexedDB.open(name));
  const stores = [];
  for (const store of db.objectStoreNames) {
    const source = db.transaction(store).objectStore(store);
    const keys = await request(source.getAllKeys());
    const values = await request(source.getAll());
    stores.push({ store, inline: source.keyPath !== null, keys, values });
  }
  db.close();
  return stores;
}

async function load(name, stores) {
  const db = await request(indexedDB.open(name));
  for (const { store, inline, keys, values } of stores) {
    const tx = db.transaction(store, 'readwrite');
    const target = tx.objectStore(store);
    target.clear();
    values.forEach((value, i) => (inline ? target.put(value) : target.put(value, keys[i])));
    await committed(tx);
  }
  db.close();
}

async function snapshots() {
  const open = indexedDB.open('harness-snapshots', 1);
  open.onupgradeneeded = () => open.result.createObjectStore('slots');
  return request(open);
}

window.harness = {
  open: ({ userId, deviceId, storeName, check = true }) =>
    guard(async () => {
      me = { user: userId, device: deviceId, store: storeName, check };
      session = await port.open({
        userId,
        deviceId,
        storeName,
        // The same key for every store: a copied store opens only with it.
        storeKey: new Uint8Array(32).fill(7),
        send: (kind, body, route) => post('/__relay/request', { ...me, kind, body, route }),
        checkState: check
          ? async (generation) => {
              const verdict = await report(generation, true);
              if (!verdict.ok) {
                throw Object.assign(new Error('The service refused an older state.'), {
                  code: 'state_rolled_back',
                });
              }
            }
          : undefined,
      });
      session.onVerification(watch);
      return true;
    }),
  generation: () => guard(async () => session.generation()),
  // Copies the named databases into a harness database, or puts such a copy back. Use only
  // while nothing in the page has the named databases open.
  snapshot: (names, slot) =>
    guard(async () => {
      const copy = {};
      for (const name of names) copy[name] = await dump(name);
      const db = await snapshots();
      const tx = db.transaction('slots', 'readwrite');
      tx.objectStore('slots').put(copy, slot);
      await committed(tx);
      db.close();
      return Object.values(copy).reduce(
        (sum, stores) => sum + stores.reduce((n, s) => n + s.values.length, 0),
        0,
      );
    }),
  restore: (slot) =>
    guard(async () => {
      const db = await snapshots();
      const copy = await request(db.transaction('slots').objectStore('slots').get(slot));
      db.close();
      for (const [name, stores] of Object.entries(copy)) await load(name, stores);
      return Object.keys(copy);
    }),
  deleteDatabase: (name) =>
    guard(
      () =>
        new Promise((resolve, reject) => {
          const r = indexedDB.deleteDatabase(name);
          r.onsuccess = () => resolve(true);
          r.onerror = () => reject(r.error);
          r.onblocked = () => reject(new Error('blocked'));
        }),
    ),
  clearStore: (name, store) =>
    guard(
      () =>
        new Promise((resolve, reject) => {
          const open = indexedDB.open(name);
          open.onerror = () => reject(open.error);
          open.onsuccess = () => {
            const tx = open.result.transaction(store, 'readwrite');
            tx.objectStore(store).clear();
            tx.onabort = () => reject(tx.error);
            tx.oncomplete = () => {
              open.result.close();
              resolve(true);
            };
          };
        }),
    ),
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
      atDone: atDone.get(id) ?? null,
    };
  },
  act: (id, action) => guard(() => flows.get(id)[action]()),
  encrypt: (roomId, peer, text, messageId) =>
    guard(() => reported(() => session.encrypt(roomId, peer, text, messageId))),
  decrypt: (envelope) => guard(() => reported(() => session.decrypt(envelope))),
  close: () => guard(() => session?.close()),
  destroy: (storeName) => guard(() => port.destroy(storeName)),
  databases: () => guard(async () => (await indexedDB.databases()).map((db) => db.name).sort()),
};
document.body.dataset.ready = 'true';
