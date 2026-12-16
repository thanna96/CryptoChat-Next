// Automatic retry of one queued send. Times are milliseconds. The version 7 ID
// fixes the attempt time on the device clock at the first attempt. `mark` is the
// highest local or service time the installation has seen, so a clock rolled back
// after the attempt cannot lengthen the automatic window.
//
// Options for the owner. `current` is the agreed rule and the default everywhere:
// the client retries for 24 hours and the service accepts the ID until 23 h 55 min.
// `client-cutoff` stops automatic retries 10 minutes early. `service-window` lets
// the service accept until 24 h 5 min and acknowledge a retry of a cleared row.
const minute = 60000;
const day = 24 * 60 * minute;
globalThis.retryWindows = {
  current: { client: day, service: day - 5 * minute },
  'client-cutoff': { client: day - 10 * minute, service: day - 5 * minute },
  'service-window': { client: day, service: day + 5 * minute },
};

globalThis.retryDecision = function (attempt, now, mark = now, option = 'current') {
  const window = globalThis.retryWindows[option];
  if (!window || ![attempt, now, mark].every(Number.isSafeInteger)) throw Error('Invalid retry');
  return Math.max(now, mark) < attempt + window.client ? 'retry' : 'confirm';
};
