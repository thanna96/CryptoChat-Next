import type { Conversation, SampleMessage } from '@cryptochat/contracts';
import { sampleConversations } from '@cryptochat/fixtures';

export type Demo = {
  conversations: Conversation[];
  drafts: Record<string, string>;
  offline: boolean;
  readIndicators: boolean;
  nextId: number;
};

export function createDemo(now: number): Demo {
  return {
    conversations: sampleConversations(now),
    drafts: {},
    offline: false,
    readIndicators: true,
    nextId: 1,
  };
}

export type Action =
  | { type: 'open' | 'favorite' | 'confirm'; id: string }
  | { type: 'draft'; id: string; text: string }
  | { type: 'send'; id: string; now: number }
  | { type: 'retry'; id: string; messageId: string }
  | { type: 'connection' | 'indicators' }
  | { type: 'reset'; now: number };

export const textLimit = 2000;

export function reduceDemo(state: Demo, action: Action): Demo {
  switch (action.type) {
    case 'reset':
      return createDemo(action.now);
    case 'indicators':
      return { ...state, readIndicators: !state.readIndicators };
    case 'connection':
      return {
        ...state,
        offline: !state.offline,
        conversations: state.offline
          ? state.conversations.map((thread) => ({
              ...thread,
              messages: thread.messages.map((message) =>
                message.delivery === 'queued' ? { ...message, delivery: 'delivered' } : message,
              ),
            }))
          : state.conversations,
      };
  }

  const current = state.conversations.find((thread) => thread.id === action.id);
  if (!current) return state;
  function update(thread: Conversation): Demo {
    return {
      ...state,
      conversations: state.conversations.map((item) => (item.id === thread.id ? thread : item)),
    };
  }
  switch (action.type) {
    case 'open':
      return current.unread ? update({ ...current, unread: 0 }) : state;
    case 'favorite':
      return update({ ...current, favorite: !current.favorite });
    case 'confirm':
      return update({ ...current, checked: true });
    case 'draft': {
      if (!current.checked) return state;
      // A platform input may cut a surrogate pair at its UTF-16 length limit.
      const text = action.text.slice(0, textLimit).replace(/[\uD800-\uDBFF]$/u, '');
      return { ...state, drafts: { ...state.drafts, [current.id]: text } };
    }
    case 'retry': {
      if (!current.checked) return state;
      return update({
        ...current,
        messages: current.messages.map((message) =>
          message.id === action.messageId && message.delivery === 'failed'
            ? { ...message, delivery: state.offline ? 'queued' : 'delivered' }
            : message,
        ),
      });
    }
    case 'send': {
      const text = state.drafts[current.id]?.trim();
      if (!text || !current.checked) return state;
      const message: SampleMessage = {
        id: 'local-' + state.nextId,
        time: action.now,
        text,
        from: 'me',
        delivery: state.offline ? 'queued' : 'delivered',
      };
      return {
        ...state,
        conversations: [
          { ...current, messages: [...current.messages, message] },
          ...state.conversations.filter((item) => item.id !== current.id),
        ],
        drafts: { ...state.drafts, [current.id]: '' },
        nextId: state.nextId + 1,
      };
    }
  }
}

export type Filter = 'All' | 'Unread' | 'Favorites';

export function filteredThreads(list: Conversation[], filter: Filter, query: string) {
  const term = query.trim().toLowerCase();
  return list.filter((c) => {
    if (filter === 'Unread' && !c.unread) return false;
    if (filter === 'Favorites' && !c.favorite) return false;
    return (
      !term ||
      c.name.toLowerCase().includes(term) ||
      ('@' + c.username).includes(term) ||
      c.messages.some((m) => m.text.toLowerCase().includes(term))
    );
  });
}
