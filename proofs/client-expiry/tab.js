/* global document, window, fetch, store, requestAnimationFrame */
// Run in Chromium itself. The foreground tab closes itself after the original has
// lost focus, so only native visibility and focus events can trigger a recheck.
async function observeTabs() {
  const frames = [];
  let rendered = 0;
  function tick() {
    rendered++;
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
  const text = (id) => document.getElementById(id).textContent;
  for (const seq of [1, 2, 3, 4, 5]) {
    while (window.report?.seq !== seq) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    const { firstBlank, activation, signals } = window.report;
    const { copy } = (await store()).records;
    frames.push({
      body: text('body'),
      preview: text('preview'),
      stored: copy ?? null,
      firstBlank,
      signal: activation.signal,
      trusted: activation.trusted,
      transitions: signals.slice(-2),
    });
    if (seq === 5) break;
    // Both observations run in the second window, even when animation in this
    // tab has stopped. The first snapshot waits for the hidden event to settle.
    window.hiddenState = () => ({
      hidden: document.hidden,
      blank: !text('body') && !text('preview'),
      rendered,
    });
    if (!window.open('/park', '_blank')) throw Error('Background check could not open a tab');
  }
  return frames;
}

observeTabs()
  .then((frames) => fetch('/result', { method: 'POST', body: JSON.stringify(frames) }))
  .catch(() => fetch('/result', { method: 'POST', body: '[]' }));
