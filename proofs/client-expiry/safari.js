/* global window, document, fetch, store, requestAnimationFrame, crypto, MutationObserver */
// Loaded after the expiry page. This script observes the page without
// triggering any lifecycle events, renders or policy calls.
const instance = crypto.randomUUID();
const sample = () => ({
  body: document.getElementById('body').textContent,
  preview: document.getElementById('preview').textContent,
});
const post = (path, value) =>
  fetch('./' + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(value),
  });
let navigated = false;
let needsSample = true;
let showedText = false;
const transitions = [];
document.addEventListener('visibilitychange', (event) => {
  const { body, preview } = sample();
  transitions.push([document.visibilityState, event.isTrusted, !body && !preview]);
  if (document.hidden) {
    needsSample = true;
    showedText = false;
  }
});
window.addEventListener('pagehide', () => {
  navigated = true;
});
new MutationObserver(() => {
  const { body, preview } = sample();
  if (body || preview) showedText = true;
}).observe(document.body, { childList: true, subtree: true, characterData: true });

async function observe() {
  let sequence = 0;
  for (;;) {
    await new Promise((resolve) => requestAnimationFrame(resolve));
    if (document.hidden) continue;
    // The server withholds the new clock until it has this separate
    // observation in a visible frame. The old report can still exist.
    if (needsSample) {
      needsSample = false;
      const before = (await store()).records;
      await post('blank', {
        instance,
        sequence: sequence + 1,
        ...sample(),
        copy: before.copy ?? null,
      });
    }
    const report = window.report;
    if (!report || report.seq === sequence) continue;
    sequence = report.seq;
    const { copy, guard } = (await store()).records;
    await post('result', {
      instance,
      sequence,
      navigated,
      showedText,
      ...sample(),
      transitions: transitions.splice(0),
      firstBlank: report.firstBlank,
      activation: report.activation,
      deadline: report.deadline,
      copy: copy ?? null,
      retired: guard.retired,
    });
  }
}
observe().catch(() => post('result', { failed: true }));
