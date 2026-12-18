// In-memory delivery for the single-candidate proof. It wraps the verification relay's key and
// to-device endpoints and adds the two things a persistent client needs from a server: sync
// tokens, so an interrupted client gets unacknowledged to-device events again, and a room
// timeline read from a cursor, with one stored event per sender transaction ID.
// It never decrypts, signs or decides trust. Synthetic participants only.
import { createRelay } from '../verification/relay.mjs';

const slot = (user, device) => user + '|' + device;

export function createDelivery() {
  const relay = createRelay();
  const pending = new Map(); // slot -> { base, entries: [{ event } | { changed }] }
  const feeds = new Map(); // slot -> room events in delivery order
  const transactions = new Map(); // sender slot|txn -> { eventId, content }
  const submissions = []; // every accepted or repeated submission, for the driver
  // A dishonest relay can withhold a copy from one recipient by returning null.
  const hooks = { room: null };
  let sequence = 0;

  function register(user, device) {
    relay.register(user, device);
    pending.set(slot(user, device), { base: 0, entries: [] });
    feeds.set(slot(user, device), []);
  }

  function queueOf(user, device) {
    const queue = pending.get(slot(user, device));
    if (!queue) throw Error('Unknown participant');
    return queue;
  }

  // Events stay queued until the client presents a later token, as a sync token would.
  function sync(user, device, since = 0) {
    const queue = queueOf(user, device);
    const fresh = relay.sync(user, device);
    for (const event of fresh.events) queue.entries.push({ event });
    for (const changed of fresh.changed) queue.entries.push({ changed });
    const drop = Math.max(0, Math.min(since - queue.base, queue.entries.length));
    queue.entries.splice(0, drop);
    queue.base += drop;
    return {
      events: queue.entries.filter((entry) => entry.event).map((entry) => entry.event),
      changed: [...new Set(queue.entries.filter((e) => e.changed).map((e) => e.changed))],
      oneTimeKeyCount: fresh.oneTimeKeyCount,
      next: queue.base + queue.entries.length,
    };
  }

  // A repeated transaction ID returns the stored event and never stores a second copy.
  // A different body under the same transaction ID is refused, as a homeserver would.
  function submit(user, device, txnId, content) {
    const key = slot(user, device) + '|' + txnId;
    const body = JSON.stringify(content);
    const known = transactions.get(key);
    submissions.push({ user, device, txnId, repeated: Boolean(known), content: body });
    if (known) {
      if (known.content !== body) throw Error('Transaction reused with different content');
      return { event_id: known.eventId, repeated: true };
    }
    sequence += 1;
    const eventId = '$synthetic-' + sequence;
    transactions.set(key, { eventId, content: body });
    const event = { event_id: eventId, sender: user, type: 'm.room.encrypted', content };
    for (const [target, feed] of feeds) {
      if (target === slot(user, device)) continue;
      const [targetUser, targetDevice] = target.split('|');
      const copy = structuredClone(event);
      const forwarded = hooks.room
        ? hooks.room(copy, { user: targetUser, device: targetDevice })
        : copy;
      if (forwarded) feed.push(forwarded);
    }
    return { event_id: eventId, repeated: false };
  }

  function room(user, device, cursor = 0) {
    const feed = feeds.get(slot(user, device));
    if (!feed) throw Error('Unknown participant');
    return { events: structuredClone(feed.slice(cursor)), next: feed.length };
  }

  // A dishonest relay can place any event, altered or repeated, in one recipient's feed.
  function inject(user, device, event) {
    const feed = feeds.get(slot(user, device));
    if (!feed) throw Error('Unknown participant');
    feed.push(structuredClone(event));
  }

  const events = () =>
    [...transactions.values()].map(({ eventId, content }) => ({
      event_id: eventId,
      content: JSON.parse(content),
    }));

  return {
    relay,
    hooks,
    register,
    sync,
    submit,
    room,
    inject,
    events,
    submissions,
    remove: (user, device) => relay.remove(user, device),
  };
}

// Requests a page may make. Each maps to one relay or delivery call.
export function handle(delivery, request) {
  const { op, user, device } = request;
  const sender = { user, device };
  switch (op) {
    case 'keysUpload':
      return delivery.relay.keysUpload(sender, request.body);
    case 'keysQuery':
      return delivery.relay.keysQuery(sender, request.body);
    case 'keysClaim':
      return delivery.relay.keysClaim(sender, request.body);
    case 'toDevice':
      return delivery.relay.toDevice(sender, request.eventType, request.body);
    case 'signaturesUpload':
      return delivery.relay.signaturesUpload(sender, request.body);
    case 'signingKeysUpload':
      return delivery.relay.signingKeysUpload(sender, request.body);
    case 'sync':
      return delivery.sync(user, device, request.since);
    case 'room':
      return delivery.room(user, device, request.cursor);
    case 'submit':
      return delivery.submit(user, device, request.txnId, request.content);
    default:
      throw Error('Unknown operation');
  }
}
