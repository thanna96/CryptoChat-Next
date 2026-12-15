import type { Conversation, Delivery, SampleMessage } from '@cryptochat/contracts';

type Line = [number, SampleMessage['from'], string, Delivery?];

function conversation(
  now: number,
  person: Omit<Conversation, 'messages'>,
  lines: Line[],
): Conversation {
  return {
    ...person,
    messages: lines.map(([minutes, from, text, delivery], index) => ({
      id: person.id + '-' + index,
      from,
      text,
      time: now - minutes * 60_000,
      delivery,
    })),
  };
}

export function sampleConversations(now: number): Conversation[] {
  return [
    conversation(
      now,
      {
        id: 'maya',
        name: 'Maya Chen',
        username: 'mayachen',
        portrait: 0,
        checked: true,
        favorite: true,
        unread: 0,
      },
      [
        [24, 'contact', 'Hey! Still up for a photo walk tomorrow?'],
        [22, 'me', 'Absolutely! Want to start at the ferry building?', 'read'],
        [19, 'contact', 'Yes! The light is so good there in the morning.'],
        [18, 'contact', 'How does 8:30 sound?'],
        [12, 'me', 'Perfect. I’ll bring my film camera 📷', 'read'],
        [7, 'contact', 'I’ve been wanting to try that one!'],
        [5, 'me', 'You can take the first roll 😊', 'read'],
        [2, 'contact', 'Deal! Coffee before we head out?'],
      ],
    ),
    conversation(
      now,
      {
        id: 'marcus',
        name: 'Marcus Reed',
        username: 'marcusreed',
        portrait: 1,
        checked: true,
        favorite: true,
        unread: 2,
      },
      [
        [72, 'me', 'Did the test prints come in?', 'read'],
        [28, 'contact', 'Just picked them up.'],
        [25, 'contact', 'The colors turned out so well!'],
      ],
    ),
    conversation(
      now,
      {
        id: 'nora',
        name: 'Nora Ellis',
        username: 'noraellis',
        portrait: 2,
        checked: true,
        favorite: false,
        unread: 0,
      },
      [
        [89, 'contact', 'I’m by the ticket booth. Are you close?'],
        [57, 'me', 'On my way now!', 'delivered'],
      ],
    ),
    conversation(
      now,
      {
        id: 'arjun',
        name: 'Arjun Patel',
        username: 'arjunp',
        portrait: 3,
        checked: true,
        favorite: false,
        unread: 1,
      },
      [
        [143, 'me', 'Let me know when the game starts.', 'read'],
        [112, 'contact', 'We’re on for Saturday 🎾'],
      ],
    ),
    conversation(
      now,
      {
        id: 'amara',
        name: 'Amara Brooks',
        username: 'amarab',
        portrait: 4,
        checked: true,
        favorite: false,
        unread: 0,
      },
      [
        [185, 'contact', 'I left a bag of those beans on your desk.'],
        [147, 'me', 'Thank you for the coffee!', 'read'],
      ],
    ),
    conversation(
      now,
      {
        id: 'theo',
        name: 'Theo Walker',
        username: 'theow',
        portrait: 5,
        checked: true,
        favorite: false,
        unread: 0,
      },
      [
        [236, 'contact', 'Could you bring the spare tripod?'],
        [219, 'me', 'I’ll put it in the car.', 'failed'],
      ],
    ),
    conversation(
      now,
      {
        id: 'sofia',
        name: 'Sofia Rivera',
        username: 'sofiar',
        portrait: 6,
        checked: true,
        favorite: true,
        unread: 0,
      },
      [
        [321, 'me', 'Let’s try that new spot on 5th.', 'read'],
        [307, 'contact', 'Sounds good to me!'],
      ],
    ),
    conversation(
      now,
      {
        id: 'kai',
        name: 'Kai Park',
        username: 'kaipark',
        portrait: 7,
        checked: false,
        favorite: false,
        unread: 0,
      },
      [],
    ),
  ];
}
