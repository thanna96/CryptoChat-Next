// Release policy for a synthetic queued message. It reads trust decisions from the SDK
// and adds one product rule: a message stays bound to the identity seen when it was queued.

export function holdReason({ queuedMasterKey, identity }) {
  if (!identity) return 'no published identity';
  if (!queuedMasterKey) return 'queued without an identity';
  if (identity.masterKey !== queuedMasterKey) return 'identity changed after queueing';
  if (identity.violation) return 'verified identity changed';
  if (!identity.verified) return 'identity not verified';
  return null;
}

export function createOutbox() {
  const items = [];
  return {
    items,
    queue(peer, text, masterKey) {
      const item = { peer, text, queuedMasterKey: masterKey ?? null, state: 'queued' };
      items.push(item);
      return item;
    },
    // A stale item is never retargeted. The sender must queue it again after verifying.
    decide(item, identity) {
      if (item.state !== 'queued') return item.state;
      const reason = holdReason({ queuedMasterKey: item.queuedMasterKey, identity });
      if (reason === 'identity changed after queueing') item.state = 'needs confirmation';
      return reason;
    },
  };
}
