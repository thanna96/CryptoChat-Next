// In-memory stand-in for the few Matrix key and to-device endpoints the crypto machine calls.
// It stores and forwards what the SDK produces. It never signs, verifies or decides trust.
// Synthetic participants only. No network, accounts or homeserver behavior beyond this.

const clone = (value) => structuredClone(value);
const slot = (user, device) => user + '|' + device;

export function createRelay() {
  const devices = new Map(); // user -> Map(device -> device_keys)
  const oneTimeKeys = new Map(); // slot -> Map(keyId -> key)
  const fallbackKeys = new Map(); // slot -> Map(keyId -> key)
  const crossSigning = new Map(); // user -> { master, self_signing, user_signing }
  const endorsements = new Map(); // signer|target -> signatures on the target master key
  const inbox = new Map(); // slot -> events
  const changed = new Map(); // slot -> Set(user)
  const log = [];

  // Hooks let a scenario act as a dishonest relay. The default forwards everything unchanged.
  const hooks = {
    toDevice: (event) => event,
    query: (response) => response,
  };

  const everyone = () => [...inbox.keys()];
  const announce = (user) => {
    for (const target of everyone()) changed.get(target).add(user);
  };
  const userDevices = (user) => {
    if (!devices.has(user)) devices.set(user, new Map());
    return devices.get(user);
  };
  const keyIdOf = (key) => Object.keys(key?.keys ?? {})[0];

  function register(user, device) {
    const id = slot(user, device);
    if (inbox.has(id)) throw Error('Participant already registered');
    inbox.set(id, []);
    changed.set(id, new Set());
    oneTimeKeys.set(id, new Map());
    fallbackKeys.set(id, new Map());
  }

  function remove(user, device) {
    userDevices(user).delete(device);
    announce(user);
  }

  function keysUpload(sender, body) {
    const id = slot(sender.user, sender.device);
    if (body.device_keys) {
      const keys = body.device_keys;
      if (keys.user_id !== sender.user || keys.device_id !== sender.device) {
        throw Error('Device keys must describe the uploading device');
      }
      userDevices(sender.user).set(sender.device, clone(keys));
      announce(sender.user);
    }
    for (const [keyId, key] of Object.entries(body.one_time_keys ?? {})) {
      oneTimeKeys.get(id).set(keyId, clone(key));
    }
    for (const [keyId, key] of Object.entries(body.fallback_keys ?? {})) {
      fallbackKeys.get(id).set(keyId, clone(key));
    }
    return { one_time_key_counts: { signed_curve25519: oneTimeKeys.get(id).size } };
  }

  function signingKeysUpload(sender, body) {
    const current = crossSigning.get(sender.user) ?? {};
    const next = { ...current };
    for (const name of ['master_key', 'self_signing_key', 'user_signing_key']) {
      if (!body[name]) continue;
      if (body[name].user_id !== sender.user) throw Error('Signing keys must be the sender’s');
      next[name] = clone(body[name]);
    }
    crossSigning.set(sender.user, next);
    announce(sender.user);
    return {};
  }

  function signaturesUpload(sender, body) {
    for (const [target, keys] of Object.entries(body)) {
      for (const [keyId, signed] of Object.entries(keys)) {
        const mine = signed.signatures?.[sender.user] ?? {};
        if (target === sender.user) {
          const device = userDevices(target).get(keyId);
          const cross = crossSigning.get(target) ?? {};
          const holder =
            device ??
            [cross.master_key, cross.self_signing_key].find(
              (key) => keyIdOf(key) === 'ed25519:' + keyId,
            );
          if (!holder) continue;
          holder.signatures ??= {};
          holder.signatures[sender.user] = { ...holder.signatures[sender.user], ...mine };
        } else {
          // Another user’s endorsement of a master key is only returned to the signer.
          const master = crossSigning.get(target)?.master_key;
          if (keyIdOf(master) !== 'ed25519:' + keyId) continue;
          endorsements.set(sender.user + '|' + target + '|' + keyId, clone(mine));
        }
        announce(target);
      }
    }
    return { failures: {} };
  }

  function keysQuery(sender, body) {
    const response = {
      device_keys: {},
      master_keys: {},
      self_signing_keys: {},
      user_signing_keys: {},
      failures: {},
    };
    for (const user of Object.keys(body.device_keys ?? {})) {
      response.device_keys[user] = Object.fromEntries(clone([...userDevices(user)]));
      const cross = crossSigning.get(user);
      if (!cross?.master_key) continue;
      const master = clone(cross.master_key);
      const keyId = keyIdOf(master).slice('ed25519:'.length);
      const endorsed = endorsements.get(sender.user + '|' + user + '|' + keyId);
      if (endorsed) {
        master.signatures[sender.user] = { ...master.signatures[sender.user], ...endorsed };
      }
      response.master_keys[user] = master;
      if (cross.self_signing_key) response.self_signing_keys[user] = clone(cross.self_signing_key);
      if (user === sender.user && cross.user_signing_key) {
        response.user_signing_keys[user] = clone(cross.user_signing_key);
      }
    }
    return hooks.query(response, sender);
  }

  function keysClaim(sender, body) {
    const claimed = {};
    for (const [user, wanted] of Object.entries(body.one_time_keys ?? {})) {
      for (const device of Object.keys(wanted)) {
        const id = slot(user, device);
        const pool = oneTimeKeys.get(id);
        const next = pool?.keys().next();
        let entry;
        if (next && !next.done) {
          entry = [next.value, pool.get(next.value)];
          pool.delete(next.value);
        } else {
          entry = fallbackKeys.get(id)?.entries().next().value;
        }
        if (!entry) continue;
        claimed[user] ??= {};
        claimed[user][device] = { [entry[0]]: clone(entry[1]) };
      }
    }
    return { one_time_keys: claimed, failures: {} };
  }

  function toDevice(sender, type, body) {
    for (const [user, targets] of Object.entries(body.messages ?? {})) {
      for (const [device, content] of Object.entries(targets)) {
        const recipients = device === '*' ? [...userDevices(user).keys()] : [device];
        for (const target of recipients) {
          const box = inbox.get(slot(user, target));
          if (!box) continue;
          const event = hooks.toDevice(
            { sender: sender.user, type, content: clone(content) },
            { user, device: target },
          );
          log.push({ from: sender, to: { user, device: target }, type, dropped: !event });
          if (event) box.push(event);
        }
      }
    }
    return {};
  }

  function sync(user, device) {
    const id = slot(user, device);
    const events = inbox.get(id).splice(0);
    const users = [...changed.get(id)];
    changed.get(id).clear();
    return { events, changed: users, oneTimeKeyCount: oneTimeKeys.get(id).size };
  }

  const pending = () =>
    [...inbox.values()].some((box) => box.length > 0) ||
    [...changed.values()].some((users) => users.size > 0);

  return {
    hooks,
    log,
    register,
    remove,
    pending,
    sync,
    keysUpload,
    keysQuery,
    keysClaim,
    toDevice,
    signingKeysUpload,
    signaturesUpload,
  };
}

// Offsets follow the QR payload in the Matrix client-server specification.
export function qrFields(bytes) {
  const header = 'MATRIX';
  for (let i = 0; i < header.length; i += 1) {
    if (bytes[i] !== header.charCodeAt(i)) throw Error('Not a Matrix verification QR payload');
  }
  const length = (bytes[8] << 8) | bytes[9];
  const first = 10 + length;
  return {
    version: bytes[6],
    mode: bytes[7],
    flowId: new TextDecoder().decode(bytes.slice(10, first)),
    first,
    second: first + 32,
    secret: first + 64,
  };
}

export function replaceBytes(bytes, offset, replacement) {
  const copy = new Uint8ClampedArray(bytes);
  copy.set(replacement, offset);
  return copy;
}
