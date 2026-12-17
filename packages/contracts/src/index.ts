/**
 * Display-only data for the local demo. These states are never delivery evidence. The live
 * client also shows `sent` once the service accepted a message.
 */
export type Delivery = 'queued' | 'failed' | 'sent' | 'delivered' | 'read';

export type SampleMessage = {
  id: string;
  text: string;
  time: number;
  from: 'me' | 'contact';
  delivery?: Delivery;
  /** The live build's explanation for a queued or failed message, with the next step. */
  note?: string;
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
