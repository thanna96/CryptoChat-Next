import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createDemo,
  filteredThreads,
  reduceDemo,
  textLimit,
  type Demo,
} from '../apps/client/src/features/demo.ts';
import { dayLabel, preview } from '../apps/client/src/features/presentation.ts';

const epoch = Date.parse('2026-12-10T18:00:00Z');
const first = createDemo(epoch);
function find(state: Demo, id = 'maya') {
  const thread = state.conversations.find((c) => c.id === id);
  assert.ok(thread);
  return thread;
}
const last = (state: Demo, id = 'maya') => find(state, id).messages.at(-1);
const draft = (text: string, id = 'maya') => reduceDemo(first, { type: 'draft', id, text });

test('all contacts have distinct local portraits and ordered samples', () => {
  assert.equal(
    new Set(first.conversations.map((c) => c.portrait)).size,
    first.conversations.length,
  );
  const messages = first.conversations.flatMap((c) => c.messages);
  assert.equal(new Set(messages.map((m) => m.id)).size, messages.length);
  for (const thread of first.conversations) {
    assert.ok(thread.portrait >= 0 && thread.portrait < 8);
    assert.deepEqual(
      thread.messages,
      thread.messages.toSorted((a, b) => a.time - b.time),
    );
    if (!thread.checked) assert.equal(thread.messages.length, 0);
  }
});

test('search is case-insensitive across the sample inbox, with independent filters', () => {
  const list = first.conversations;
  assert.deepEqual(
    filteredThreads(list, 'Unread', '').map((t) => t.id),
    ['marcus', 'arjun'],
  );
  assert.deepEqual(
    filteredThreads(list, 'Favorites', ' @MAYA ').map((t) => t.id),
    ['maya'],
  );
  assert.deepEqual(filteredThreads(list, 'All', 'TENNIS'), []);
  assert.equal(filteredThreads(list, 'All', 'FERRY')[0]?.id, 'maya');
  const opened = reduceDemo(first, { type: 'open', id: 'marcus' });
  assert.equal(filteredThreads(opened.conversations, 'Unread', '').length, 1);
  const starred = reduceDemo(opened, { type: 'favorite', id: 'arjun' });
  assert.equal(filteredThreads(starred.conversations, 'Favorites', 'arjun').length, 1);
});

test('an unverified or unknown contact cannot receive a draft or send', () => {
  for (const id of ['kai', 'missing']) {
    assert.equal(draft('hello', id), first);
    const injected = { ...first, drafts: { [id]: 'test' } };
    assert.equal(reduceDemo(injected, { type: 'send', id, now: epoch }), injected);
  }
  const accepted = reduceDemo(first, { type: 'confirm', id: 'kai' });
  assert.equal(find(accepted, 'kai').checked, true);
  assert.equal(find(first, 'kai').checked, false);
});

test('sending trims whitespace, preserves unicode and other drafts, and cannot submit twice', () => {
  const queued = draft('  Hi! 👋\n明日  ', 'nora');
  const two = reduceDemo(queued, { type: 'draft', id: 'maya', text: 'Not ready yet' });
  const sent = reduceDemo(two, { type: 'send', id: 'nora', now: epoch });
  assert.equal(sent.conversations[0]?.id, 'nora');
  assert.equal(last(sent, 'nora')?.text, 'Hi! 👋\n明日');
  assert.equal(sent.drafts.maya, 'Not ready yet');
  assert.equal(sent.drafts.nora, '');
  assert.equal(reduceDemo(sent, { type: 'send', id: 'nora', now: epoch }), sent);
  assert.equal(reduceDemo(draft('  '), { type: 'send', id: 'maya', now: epoch }).nextId, 1);
  assert.equal(draft('a'.repeat(textLimit + 2)).drafts.maya?.length, textLimit);
});

test('an emoji at the text limit stays intact or is omitted as a whole', () => {
  const roomForOne = 'x'.repeat(textLimit - 1);
  const roomForTwo = 'x'.repeat(textLimit - 2);
  assert.equal(draft(roomForOne + '📷').drafts.maya, roomForOne);
  assert.equal(draft(roomForTwo + '📷').drafts.maya, roomForTwo + '📷');
});

test('queue, retry and reconnect update the same sample entry without duplicate bubbles', () => {
  const disconnected = reduceDemo(draft('Sample note'), { type: 'connection' });
  const queued = reduceDemo(disconnected, { type: 'send', id: 'maya', now: epoch });
  const failed = last(queued, 'theo')!;
  assert.equal(failed.delivery, 'failed');
  assert.equal(last(queued)?.delivery, 'queued');
  const retry = reduceDemo(queued, { type: 'retry', id: 'theo', messageId: failed.id });
  assert.equal(last(retry, 'theo')?.delivery, 'queued');
  const online = reduceDemo(retry, { type: 'connection' });
  assert.equal(last(online, 'theo')?.delivery, 'delivered');
  assert.equal(last(online, 'theo')?.id, failed.id);
  assert.equal(last(online)?.id, last(queued)?.id);
  assert.equal(last(online)?.delivery, 'delivered');
  assert.equal(find(online, 'theo').messages.length, find(first, 'theo').messages.length);
  assert.deepEqual(reduceDemo(online, { type: 'retry', id: 'theo', messageId: failed.id }), online);
});

test('hiding indicators leaves sample statuses intact and reset clears local changes', () => {
  const state = reduceDemo(draft('Local note'), { type: 'indicators' });
  assert.equal(state.readIndicators, false);
  assert.equal(state.conversations, first.conversations);
  assert.equal(preview(find(state), state.drafts.maya), 'Draft · Local note');
  assert.deepEqual(reduceDemo(state, { type: 'reset', now: epoch }), first);
});

test('chat date separators follow the local calendar at midnight', () => {
  const today = new Date(2026, 11, 15, 0, 1).getTime();
  assert.equal(dayLabel(today, today), 'Today');
  assert.equal(dayLabel(today - 120000, today), 'Yesterday');
});
