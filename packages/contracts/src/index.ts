/** Display-only data for the local demo. These states are never delivery evidence. */
export type Delivery = 'queued' | 'failed' | 'delivered' | 'read';

export type SampleMessage = {
  id: string;
  text: string;
  time: number;
  from: 'me' | 'contact';
  delivery?: Delivery;
};

export type Conversation = {
  id: string;
  name: string;
  username: string;
  portrait: number;
  checked: boolean;
  favorite: boolean;
  unread: number;
  messages: SampleMessage[];
};
