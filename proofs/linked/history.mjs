// Snapshot of a trusted operator's eligible IDs and original times, in milliseconds.
// A missing row means "do not transfer". A changed row needs a fresh export.
const week = 7 * 24 * 60 * 60 * 1000;

export function selectHistory(copies, eligible, now) {
  if (!Number.isSafeInteger(now) || now < 0) throw Error('Invalid clock');
  const current = new Map(eligible.map((entry) => [entry.id, entry]));
  const seen = new Set();
  if (current.size !== eligible.length) throw Error('Conflicting grants');
  return copies.filter(({ id, accepted, read }) => {
    if (typeof id !== 'string' || !id) return false;
    if (seen.has(id)) throw Error('Repeated copy');
    seen.add(id);
    const grant = current.get(id);
    if (!grant || grant.accepted !== accepted || grant.read !== read) return false;
    if (!Number.isSafeInteger(accepted) || accepted < 0 || accepted > now) return false;
    const cutoff = accepted + week;
    if (!Number.isSafeInteger(cutoff)) return false;
    if (read === null) return now < cutoff;
    return (
      Number.isSafeInteger(read) &&
      accepted <= read &&
      read <= now &&
      read < cutoff &&
      Number.isSafeInteger(read + week) &&
      now < read + week
    );
  });
}
