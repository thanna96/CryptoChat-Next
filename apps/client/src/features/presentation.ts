import type { Conversation } from '@cryptochat/contracts';

const shortTime = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' });
const shortDate = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' });

export const clockTime = (value: number) => shortTime.format(value);

export function dayLabel(value: number, now: number) {
  const day = new Date(value).toDateString();
  const current = new Date(now);
  if (day === current.toDateString()) return 'Today';
  current.setDate(current.getDate() - 1);
  return day === current.toDateString() ? 'Yesterday' : shortDate.format(value);
}

export function preview(thread: Conversation, draft: string | undefined) {
  const last = thread.messages.at(-1);
  if (!thread.checked) return 'Verify to start chatting';
  if (draft?.trim()) return 'Draft · ' + draft;
  if (!last) return 'Start a conversation';
  return (last.from === 'me' ? 'You: ' : '') + last.text;
}
