import type { Contact } from '@cryptochat/contracts/live';

/**
 * What this installation first saw for a conversation. The service derives the crypto user ID
 * from the account and the room ID from the conversation, and a username never changes, so an
 * honest service never changes any of them for one conversation. A declined and repeated
 * request, a deleted and new account or a different person always arrive as a new
 * conversation, which needs a verification in this installation before it can be used.
 */
export type Pin = {
  cryptoUserId: string;
  roomId: string;
  username: string;
  /** A verification with this crypto user ID completed in this installation. */
  verified: boolean;
  /** The service sent different identifiers for this conversation, or shared them with another. */
  conflict: boolean;
};

export type Pins = Record<string, Pin>;

export type Pinned = {
  pins: Pins;
  /** The contact list to use: pinned identifiers, and no messaging unless the pin allows it. */
  contacts: Contact[];
  /** Conversations held because the service changed or reused their identifiers. */
  conflicts: Set<string>;
  changed: boolean;
};

const same = (pin: Pin, contact: Contact) =>
  pin.cryptoUserId === contact.cryptoUserId &&
  pin.roomId === contact.roomId &&
  pin.username === contact.username;

/**
 * Checks a full contact list from the service against the pins.
 *
 * - A conversation seen for the first time is pinned unverified. When there were no pins at all
 *   (a new installation, or the first run of this version), each listed contact is pinned as
 *   verified if the service says this side verified it. The crypto session still refuses anyone it
 *   has not verified itself.
 * - A different identifier for a pinned conversation, or one crypto user ID or room ID in two
 *   conversations, holds every conversation involved. The hold lasts until the conversation
 *   leaves the list; nothing the service sends later lifts it.
 * - A conversation that leaves the list loses its pin.
 */
export function pinContacts(previous: Pins | undefined, contacts: Contact[]): Pinned {
  const adopt = previous === undefined;
  const before = previous ?? {};
  const pins: Pins = {};
  let changed = adopt;
  for (const contact of contacts) {
    const pin = before[contact.conversationId];
    if (!pin) {
      changed = true;
      pins[contact.conversationId] = {
        cryptoUserId: contact.cryptoUserId,
        roomId: contact.roomId,
        username: contact.username,
        verified: adopt && contact.iVerified,
        conflict: false,
      };
    } else if (!pin.conflict && !same(pin, contact)) {
      changed = true;
      pins[contact.conversationId] = { ...pin, conflict: true };
    } else {
      pins[contact.conversationId] = pin;
    }
  }
  if (Object.keys(before).some((id) => !(id in pins))) changed = true;

  // One person or one room in two conversations: hold both.
  for (const key of ['cryptoUserId', 'roomId'] as const) {
    const owners = new Map<string, string[]>();
    for (const contact of contacts) {
      for (const value of new Set([contact[key], pins[contact.conversationId]![key]])) {
        owners.set(value, [...(owners.get(value) ?? []), contact.conversationId]);
      }
    }
    for (const ids of owners.values()) {
      if (new Set(ids).size < 2) continue;
      for (const id of ids) {
        if (pins[id]!.conflict) continue;
        pins[id] = { ...pins[id]!, conflict: true };
        changed = true;
      }
    }
  }

  const conflicts = new Set(Object.keys(pins).filter((id) => pins[id]!.conflict));
  const guarded = contacts.map((contact): Contact => {
    const pin = pins[contact.conversationId]!;
    const usable = pin.verified && !pin.conflict;
    return {
      ...contact,
      // Encryption, decryption and verification only ever use what was pinned.
      cryptoUserId: pin.cryptoUserId,
      roomId: pin.roomId,
      username: pin.username,
      canMessage: contact.canMessage && usable,
    };
  });
  return { pins, contacts: guarded, conflicts, changed };
}

/** Records a completed verification for the conversation, unless it is held. */
export function pinVerified(pins: Pins, conversationId: string, cryptoUserId: string): Pins {
  const pin = pins[conversationId];
  if (!pin || pin.conflict || pin.verified || pin.cryptoUserId !== cryptoUserId) return pins;
  return { ...pins, [conversationId]: { ...pin, verified: true } };
}

/** Whether envelopes in this conversation may be decrypted and shown as from the contact. */
export function pinAllowsMessages(pins: Pins, conversationId: string): boolean {
  const pin = pins[conversationId];
  return Boolean(pin && pin.verified && !pin.conflict);
}
