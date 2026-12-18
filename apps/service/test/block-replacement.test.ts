/* eslint-disable @typescript-eslint/no-explicit-any */
// A block survives a replacement of either installation (#20). Synthetic people only. The
// harness clock stands still; tests move it with `offset`.
import assert from 'node:assert/strict';
import test from 'node:test';
import { fromEnrollment, harness, uuid7, type Harness, type Person } from './harness.ts';

async function replace(h: Harness, p: Person) {
  const { grant, body } = await h.signIn(p.email);
  const current = body.installation;
  const enrolled = await h.call('POST', '/installations', {
    body: {
      grant,
      requestId: crypto.randomUUID(),
      kind: 'browser',
      replace: {
        installationId: current.installationId,
        generation: current.generation,
        acknowledgeReset: true,
      },
    },
  });
  assert.equal(enrolled.status, 201, JSON.stringify(enrolled.body));
  return fromEnrollment(p.name, p.email, enrolled.body);
}

let txn = 0;
const toDevice = (h: Harness, from: Person, to: Person) =>
  h.call('PUT', `/crypto/sendToDevice/m.key.verification.request/replaced-${++txn}`, {
    session: from.session,
    body: { body: { messages: { [to.userId]: { '*': { transaction_id: `r${txn}` } } } } },
  });

const contactOf = async (h: Harness, p: Person, conversation: string) =>
  (await h.call('GET', '/contacts', { session: p.session })).body.find(
    (c: any) => c.conversationId === conversation,
  );

test('a block holds through a replacement of the blocker and then of the blocked person', async (t) => {
  const h = await harness(t);
  let ada = await h.person('ada');
  let bea = await h.person('bea');
  const conversation = await h.connect(ada, bea);
  const blocked = await h.call('POST', `/contacts/${conversation}/block`, {
    session: bea.session,
  });
  assert.equal(blocked.body.state, 'blocked');
  const boundary = blocked.body.clearedAt;

  /** Everything Ada can try reaches nothing on Bea's current installation. */
  const nothingGetsThrough = async (label: string) => {
    const beaStart = (await h.call('GET', '/sync', { session: bea.session })).body.next;
    h.clock.offset += 1;
    const message = await h.call(
      'PUT',
      `/conversations/${conversation}/messages/${uuid7(h.clock.now())}`,
      { session: ada.session, body: { ciphertext: { opaque: label } } },
    );
    assert.equal(message.body.error?.code, 'not_verified', `${label}: message`);
    // A new request returns the existing contact unchanged; it never reopens or accepts.
    const request = await h.call('POST', '/contacts', {
      session: ada.session,
      body: { username: 'bea' },
    });
    assert.ok(request.status < 500, `${label}: request ${JSON.stringify(request.body)}`);
    if (request.status === 201) assert.equal(request.body.canMessage, false, label);
    // To-device events are dropped without telling Ada.
    assert.equal((await toDevice(h, ada, bea)).status, 200, `${label}: to-device answer`);
    const beaSync = await h.call('GET', `/sync?since=${beaStart}&wait=0`, {
      session: bea.session,
    });
    assert.deepEqual(beaSync.body.crypto.toDevice, [], `${label}: to-device`);
    assert.deepEqual(beaSync.body.messages, [], `${label}: envelopes`);
    const mine = await contactOf(h, bea, conversation);
    assert.equal(mine.state, 'blocked', `${label}: still blocked`);
    assert.equal(mine.canMessage, false, label);
    assert.equal(mine.clearedAt, boundary, `${label}: the boundary is kept`);
    // Ada is not told about the block.
    assert.equal((await contactOf(h, ada, conversation)).state, 'accepted', label);
  };

  await nothingGetsThrough('before any replacement');
  bea = await replace(h, bea);
  await nothingGetsThrough('after the blocker replaced');
  ada = await replace(h, ada);
  await nothingGetsThrough('after the blocked person replaced');
  // Even a verification recorded by Ada for Bea's new identity opens nothing.
  const verified = await h.call('POST', `/contacts/${conversation}/verified`, {
    session: ada.session,
    body: { peerGeneration: bea.generation },
  });
  assert.equal(verified.body.canMessage, false);
  await nothingGetsThrough('after the blocked person verified');

  // Unblocking from the replaced installation restores the contact but not trust: both changed
  // identity, so both must verify again before anything is exchanged.
  const unblocked = await h.call('POST', `/contacts/${conversation}/unblock`, {
    session: bea.session,
  });
  assert.equal(unblocked.body.state, 'accepted');
  assert.equal(unblocked.body.canMessage, false);
  h.clock.offset += 1;
  const early = await h.call(
    'PUT',
    `/conversations/${conversation}/messages/${uuid7(h.clock.now())}`,
    { session: ada.session, body: { ciphertext: { opaque: 'early' } } },
  );
  assert.equal(early.body.error.code, 'not_verified');
  await h.call('POST', `/contacts/${conversation}/verified`, {
    session: bea.session,
    body: { peerGeneration: ada.generation },
  });
  const both = await contactOf(h, ada, conversation);
  assert.equal(both.canMessage, true);
});
