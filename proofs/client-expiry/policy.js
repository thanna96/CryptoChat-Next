// One synthetic message per thread. This same function runs in the browser
// and JavaScriptCore in the Swift app. Times are integer seconds.
globalThis.advance = function (records, input, phase) {
  const week = 7 * 86400;
  // Unread copies end a week after acceptance. The earliest valid read gives a week from then.
  const deadline = (copy) => (copy.read == null ? copy.accepted + week : copy.read + week);
  const epoch = input.epoch;
  let { guard, copy } = records;
  if (guard?.epoch !== epoch) {
    guard = { epoch, now: input.now, indicators: true, retired: {} };
    copy = null;
  }
  // A slower clock cannot extend a copy that had expired by the last sync.
  // This fixture trusts the service timestamp supplied by the operator.
  const asOf = input.sync?.asOf ?? guard.now;
  if (!Number.isSafeInteger(asOf)) throw new Error('Invalid service time');
  const now = Math.max(input.now, guard.now, asOf);
  guard.now = now;
  if (input.sync) guard.indicators = input.sync.indicators;

  // The first pass only filters the copy to render. It cannot consume reports.
  // The second pass returns all pending expiry metadata, even for retired IDs.
  const report = phase !== 'prepare' && input.sync;
  const events = {};
  const expiry = [];
  // Keep the time until the service has answered this exact report. A lost
  // request or reply must produce the same event on the next connection.
  const delivered = (id, at) => {
    const ack = input.sync.ack;
    if (
      ack?.epoch === epoch &&
      ack.id === id &&
      ack.at === at &&
      ['recorded', 'kept', 'expired'].includes(ack.result)
    ) {
      return true;
    }
    expiry.push({ id, at });
    // Only the standalone suspension fixture simulates an immediate reply.
    return input.sync.assumeDelivered === true;
  };
  const retire = () => {
    const until = copy.accepted + 2 * week;
    if (until > now) {
      const marker = { until };
      if (copy.pending) marker.pendingAt = copy.read;
      guard.retired[copy.id] = marker;
    }
    copy = null;
  };
  const valid = (at) =>
    Number.isSafeInteger(at) && at >= copy.accepted && at < copy.accepted + week && at <= now;

  const checkCopy = () => {
    if (copy && (copy.epoch !== epoch || guard.retired[copy.id])) copy = null;
    if (copy && (copy.accepted > now || (copy.read != null && !valid(copy.read)))) copy = null;
    if (copy && now >= deadline(copy)) retire();
  };

  // A cold reconnect can both retire the old copy and bring a new one.
  // Admit grants before rendering only, so the report always refers to that view.
  checkCopy();
  if (phase === 'prepare' && !copy && input.grant?.epoch === epoch) {
    copy = { ...input.grant };
    checkCopy();
  }

  const other = input.sync?.read;
  if (
    copy &&
    other?.id === copy.id &&
    other.source === 'companion' &&
    valid(other.at) &&
    (copy.read == null || other.at < copy.read)
  ) {
    copy.read = other.at;
    delete copy.pending;
    if (now >= deadline(copy)) retire();
  }

  // The adapter first filters and renders. Only a visible recipient label
  // in an active thread can initiate a read. Never queue a public indicator.
  if (copy && copy.read == null && phase === 'visible' && input.view === 'recipient') {
    copy.read = now;
    copy.pending = true;
    if (input.sync && guard.indicators) events.indicator = now;
  }
  if (copy?.pending && report && delivered(copy.id, copy.read)) delete copy.pending;
  // A reconnect may itself retire the copy. Keep only the unsent read
  // time on its installation's marker, never the payload or an indicator.
  for (const [id, marker] of Object.entries(guard.retired)) {
    if (now >= marker.until) delete guard.retired[id];
    else if (report && marker.pendingAt != null && delivered(id, marker.pendingAt)) {
      delete marker.pendingAt;
    }
  }
  if (expiry.length) events.expiry = expiry;
  return copy
    ? { records: { guard, copy }, events, deadline: deadline(copy) }
    : { records: { guard }, events };
};
