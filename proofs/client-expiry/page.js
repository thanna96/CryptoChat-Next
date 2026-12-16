/* global document, window, sessionStorage, alert, fetch, store, advance */
const body = document.querySelector('#body');
const preview = document.querySelector('#preview');
let generation = 0;
const signals = [];
function conceal() {
  generation++;
  body.textContent = preview.textContent = '';
}
const blank = () => !body.textContent && !preview.textContent;

async function pulse(activation) {
  const firstBlank = blank();
  conceal();
  const current = generation;
  const input = await (await fetch('/clock')).json();
  const active = () => current === generation && !document.hidden && document.hasFocus();
  if (!active()) return;
  const apply = (visible) => store((records) => advance(records, input, visible && active()));
  let result = await apply(false);
  if (!active()) return;
  const { copy } = result.records;
  body.hidden = input.view === 'list' || input.obscured;
  body.textContent = body.hidden ? '' : (copy?.body ?? '');
  preview.textContent = copy?.preview ?? '';
  if (copy && copy.read == null && body.innerText && body.getClientRects().length) {
    result = await apply(true);
  }
  if (!active()) return;
  window.report = {
    seq: input.seq,
    deadline: result.deadline,
    events: result.events,
    activation,
    firstBlank,
    signals,
    parked: JSON.parse(sessionStorage.getItem('parked')),
  };
}
window.pulse = pulse;

window.addEventListener('pagehide', (event) => {
  signals.length = 0;
  conceal();
  sessionStorage.setItem(
    'parked',
    JSON.stringify({
      seq: window.report.seq,
      trusted: event.isTrusted,
      blank: blank(),
    }),
  );
});
document.addEventListener('visibilitychange', (event) => {
  if (document.hidden) conceal();
  signals.push([document.visibilityState, event.isTrusted, blank()]);
});
for (const signal of ['freeze', 'resume']) {
  document.addEventListener(signal, (event) => signals.push([signal, event.isTrusted, blank()]));
}
window.addEventListener('pageshow', (event) => {
  void pulse({ trusted: event.isTrusted, persisted: event.persisted });
});

// Force an execution pause independently of the browser's navigation policy.
// The real pagehide/pageshow path above is tested separately.
window.pause = async function () {
  conceal();
  let ticks = 0;
  const timer = window.setInterval(() => ticks++, 10);
  await new Promise((resolve) => window.setTimeout(resolve, 100));
  const before = ticks;
  alert('Synthetic pause');
  window.clearInterval(timer);
  await pulse({ before, ticks });
};
