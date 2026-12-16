import assert from 'node:assert/strict';

// Safari must keep the same loaded page and collect real lifecycle signals.
// The server waits for the separate blank sample before replying to /clock.
export function verifyReturn({ sequence, instance, blank, frame, previous, copy, deadline }) {
  assert.ok(instance);
  assert.equal(frame.sequence, sequence);
  assert.equal(frame.instance, instance);
  assert.equal(frame.navigated, false);
  // If storage was silently cleared in the background, empty labels alone
  // cannot demonstrate that the expiry policy removed the message.
  assert.deepEqual(blank, { instance, sequence, body: '', preview: '', copy: previous });
  if (previous && !copy) {
    assert.deepEqual(frame.retired[previous.id], { until: previous.accepted + 14 * 86400 });
  }
  assert.equal(frame.firstBlank, true);
  assert.equal(frame.activation.trusted, true);
  if (sequence === 1) {
    assert.equal(frame.activation.signal, 'pageshow');
    assert.equal(frame.activation.persisted, false);
  } else {
    assert.deepEqual(frame.transitions, [
      ['hidden', true, true],
      ['visible', true, true],
    ]);
    assert.ok(['focus', 'visibilitychange'].includes(frame.activation.signal));
  }
  // Positive samples confirm the mutation observer actually saw a render.
  // Expired samples fail even if the final DOM has since been cleared.
  assert.equal(frame.showedText, Boolean(copy));
  assert.equal(frame.body, copy?.body ?? '');
  assert.equal(frame.preview, copy?.preview ?? '');
  assert.deepEqual(frame.copy, copy);
  assert.equal(frame.deadline, deadline);
}
