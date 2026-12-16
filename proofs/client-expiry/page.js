/* global document, window, sessionStorage, alert, fetch, store, advance */
const body = document.querySelector('#body');
const preview = document.querySelector('#preview');
let generation = 0;
let shown = false;
let needsCheck = true;
const signals = [];
function conceal() {
  generation++;
  body.textContent = preview.textContent = '';
}
const blank = () => !body.textContent && !preview.textContent;
const foreground = () => !document.hidden && document.hasFocus();

async function pulse(activation) {
  const firstBlank = blank();
  conceal();
  const current = generation;
  const input = await (await fetch('/clock')).json();
  const active = () => current === generation && foreground();
  if (!active()) return;
  const apply = (phase) =>
    store((records) => advance(records, input, active() ? phase : 'prepare'));
  const {
    records: { copy },
  } = await apply('prepare');
  if (!active()) return;
  body.hidden = input.view === 'list' || input.obscured;
  body.textContent = body.hidden ? '' : (copy?.body ?? '');
  preview.textContent = copy?.preview ?? '';
  const visible = body.innerText && body.getClientRects().length;
  const result = await apply(visible ? 'visible' : 'hidden');
  if (!active()) return;
  window.report = {
    seq: input.seq,
    deadline: result.deadline,
    held: result.held,
    events: result.events,
    activation,
    firstBlank,
    signals,
    parked: JSON.parse(sessionStorage.getItem('parked')),
  };
}
window.pulse = pulse;

// A tab can return without pageshow. Wait for both visibility and focus,
// and let pageshow own the first check after navigation or a cache restore.
function leave() {
  needsCheck = true;
  conceal();
}
function recheck(event) {
  if (!shown || !needsCheck || !foreground()) return;
  needsCheck = false;
  void pulse({ signal: event.type, trusted: event.isTrusted, persisted: event.persisted });
}
window.addEventListener('blur', leave);
window.addEventListener('focus', recheck);
window.addEventListener('pagehide', (event) => {
  shown = false;
  signals.length = 0;
  leave();
  sessionStorage.setItem(
    'parked',
    JSON.stringify({
      seq: window.report?.seq,
      trusted: event.isTrusted,
      blank: blank(),
    }),
  );
});
document.addEventListener('visibilitychange', (event) => {
  if (document.hidden) leave();
  signals.push([document.visibilityState, event.isTrusted, blank()]);
  if (!document.hidden) recheck(event);
});
for (const signal of ['freeze', 'resume']) {
  document.addEventListener(signal, (event) => signals.push([signal, event.isTrusted, blank()]));
}
window.addEventListener('pageshow', (event) => {
  shown = true;
  recheck(event);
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
