import type { Conversation } from '@cryptochat/contracts';
import { useEffect, useRef, useState, type Dispatch, type PropsWithChildren } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
  type ViewInstance,
} from 'react-native';
import type { Action, Demo } from '../features/demo';
import { restoreFocus } from '../platform/keyboard';
import { Avatar, Button, colors, Icon, Search, shared, Tool } from './ui';

export type Sheet = 'settings' | 'contacts' | 'details' | 'expiry' | 'check';

type Props = {
  sheet: Sheet;
  person: Conversation;
  demo: Demo;
  dispatch: Dispatch<Action>;
  open: (person: Conversation) => void;
  show: (sheet: Sheet | null) => void;
  reset: () => void;
};

const titles: Record<Sheet, string> = {
  settings: 'Demo settings',
  contacts: 'New chat',
  details: 'Chat details',
  expiry: 'Message lifetime',
  check: 'Sample verification',
};

function Toggle({
  value,
  action,
  title,
  children,
}: { value: boolean; action: () => void; title: string } & PropsWithChildren) {
  return (
    <View style={[shared.row, styles.toggle]}>
      <View style={shared.flex}>
        <Text style={styles.name}>{title}</Text>
        <Text style={shared.sub}>{children}</Text>
      </View>
      <Switch
        accessibilityLabel={title}
        value={value}
        onValueChange={action}
        trackColor={{ true: colors.accent, false: '#A6B8B4' }}
      />
    </View>
  );
}

function Person({ person }: { person: Conversation }) {
  return (
    <View style={styles.profile}>
      <Avatar index={person.portrait} size={76} />
      <Text style={shared.title}>{person.name}</Text>
      <Text style={shared.sub}>@{person.username}</Text>
    </View>
  );
}

function Choices({ demo, open }: { demo: Demo; open: (p: Conversation) => void }) {
  const [query, search] = useState('');
  const term = query.trim().toLowerCase();
  const people = demo.conversations.filter(
    (c) => c.name.toLowerCase().includes(term) || ('@' + c.username).includes(term),
  );
  return (
    <>
      <Search value={query} onChange={search} placeholder="Find a sample contact" />
      {people.map((person) => (
        <Pressable
          key={person.id}
          onPress={() => open(person)}
          accessibilityRole="button"
          accessibilityHint="Open conversation"
          style={({ pressed, hovered }) => [
            shared.row,
            styles.contact,
            (pressed || hovered) && { backgroundColor: colors.pale },
          ]}
        >
          <Avatar index={person.portrait} size={40} />
          <View style={shared.flex}>
            <Text style={styles.name}>{person.name}</Text>
            <Text style={shared.sub}>
              {person.checked ? '@' + person.username : 'Verification needed'}
            </Text>
          </View>
          <Icon name="chevron-forward" size={17} />
        </Pressable>
      ))}
      {people.length === 0 && <Text style={shared.empty}>No contacts found.</Text>}
    </>
  );
}

export function Dialogs({ sheet, person, demo, dispatch, open, show, reset }: Props) {
  const close = () => show(null);
  const closeButton = useRef<ViewInstance>(null);
  useEffect(() => {
    restoreFocus(closeButton.current);
  }, [sheet]);
  return (
    <Modal
      accessibilityLabel={titles[sheet]}
      transparent
      visible
      animationType="none"
      onRequestClose={close}
    >
      <View style={styles.overlay}>
        <Pressable
          accessible={false}
          tabIndex={-1}
          onPress={close}
          style={StyleSheet.absoluteFill}
        />
        <View accessibilityViewIsModal style={styles.card}>
          <View style={[shared.row, styles.top]}>
            <Text role="heading" aria-level={2} style={[shared.title, shared.flex]}>
              {titles[sheet]}
            </Text>
            <Tool label="Close dialog" icon="close" onPress={close} buttonRef={closeButton} />
          </View>
          <ScrollView
            key={sheet}
            tabIndex={0}
            contentContainerStyle={styles.body}
            keyboardShouldPersistTaps="handled"
          >
            {sheet === 'contacts' && <Choices demo={demo} open={open} />}
            {sheet === 'settings' && (
              <>
                <View style={[shared.row, styles.owner]}>
                  <Avatar index={8} size={50} />
                  <View style={shared.flex}>
                    <Text style={styles.name}>Alex Morgan</Text>
                    <Text style={shared.sub}>@alex · Demo profile</Text>
                  </View>
                </View>
                <Toggle
                  title="Simulate offline"
                  value={demo.offline}
                  action={() => dispatch({ type: 'connection' })}
                >
                  Queue local messages until you reconnect.
                </Toggle>
                <Toggle
                  title="Read indicators"
                  value={demo.readIndicators}
                  action={() => dispatch({ type: 'indicators' })}
                >
                  Hide read labels without changing when a message expires.
                </Toggle>
                <Button quiet onPress={() => show('expiry')}>
                  How expiry works
                </Button>
                <Button onPress={reset}>Reset demo</Button>
                <Text style={shared.sub}>
                  Reset clears your local drafts and restores all sample chats.
                </Text>
              </>
            )}
            {sheet === 'details' && (
              <>
                <Person person={person} />
                <Button
                  quiet
                  onPress={() => {
                    dispatch({ type: 'favorite', id: person.id });
                    close();
                  }}
                >
                  {person.favorite ? 'Remove from favorites' : 'Add to favorites'}
                </Button>
                <Button quiet onPress={() => show('expiry')}>
                  Message lifetime
                </Button>
                <Button onPress={() => show('check')}>
                  {person.checked ? 'View sample verification' : 'Verify contact'}
                </Button>
              </>
            )}
            {sheet === 'check' && (
              <>
                <Person person={person} />
                <Text style={styles.copy}>
                  In a real conversation, compare the code on a trusted call or scan a QR code in
                  person. Both people must confirm a match.
                </Text>
                <View style={styles.codeBox}>
                  <Text style={styles.code}>428 176</Text>
                  <Text style={shared.sub}>Example code only</Text>
                </View>
                {person.checked ? (
                  <Text style={styles.copy}>
                    Sample match complete. This demo cannot verify anyone’s identity.
                  </Text>
                ) : (
                  <Button
                    onPress={() => {
                      dispatch({ type: 'confirm', id: person.id });
                      open(person);
                    }}
                  >
                    Simulate a match
                  </Button>
                )}
                <Button quiet onPress={close}>
                  {person.checked ? 'Done' : 'Cancel'}
                </Button>
              </>
            )}
            {sheet === 'expiry' && (
              <>
                <View style={styles.codeBox}>
                  <Icon name="timer-outline" size={32} color={colors.accent} />
                  <Text style={shared.title}>7 days after reading</Text>
                  <Text style={shared.sub}>Sample message · 6d 23h remaining</Text>
                </View>
                <Text style={styles.copy}>
                  In the planned beta, an unread message expires after seven days. When the
                  recipient first sees it in the chat, a new seven-day timer starts for both people.
                </Text>
                <Text style={styles.copy}>
                  Offline reads sync when a device reconnects. A read can arrive late, but deleted
                  copies stay deleted. Hiding read indicators doesn’t hide when a message
                  disappears.
                </Text>
                <Text style={shared.sub}>
                  This local demo illustrates the rule. Sample messages reset on reload and have no
                  live timer.
                </Text>
                <Button onPress={close}>Got it</Button>
              </>
            )}
          </ScrollView>
          <Text style={styles.notice}>Local demo · Nothing is sent or encrypted.</Text>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(9,31,27,0.38)',
    padding: 18,
  },
  card: {
    maxWidth: 415,
    width: '100%',
    maxHeight: '90%',
    backgroundColor: colors.white,
    borderRadius: 23,
    overflow: 'hidden',
    boxShadow: '0 20px 76px rgba(25,45,40,0.16)',
  },
  top: {
    minHeight: 64,
    paddingHorizontal: 18,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderColor: colors.border,
  },
  body: { padding: 20, gap: 13 },
  profile: { alignItems: 'center', gap: 5, paddingBottom: 8 },
  copy: { fontSize: 15, lineHeight: 22, color: colors.ink },
  toggle: { gap: 14, paddingVertical: 7 },
  name: { fontSize: 16, fontWeight: '600', color: colors.ink, marginBottom: 3 },
  owner: { gap: 12, borderBottomWidth: 1, borderColor: colors.border, paddingBottom: 18 },
  notice: {
    fontSize: 12,
    textAlign: 'center',
    color: colors.muted,
    backgroundColor: colors.canvas,
    padding: 13,
  },
  contact: { gap: 12, padding: 5, borderRadius: 12 },
  codeBox: {
    alignItems: 'center',
    gap: 4,
    padding: 17,
    backgroundColor: colors.pale,
    borderRadius: 16,
  },
  code: { fontSize: 27, fontWeight: '600', letterSpacing: 5, color: colors.ink },
});
