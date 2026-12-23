import { limits, type Contact, type ReportReason } from '@cryptochat/contracts/live';
import { useEffect, useRef, useState, type PropsWithChildren } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type ViewInstance,
} from 'react-native';
import type { Sheet } from '../components/Dialogs';
import { Avatar, Button, colors, Flip, Icon, shared, ThemeSetting, Tool } from '../components/ui';
import { restoreFocus } from '../platform/keyboard';
import { TextField } from '../platform/TextField';
import type { EngineState, LiveEngine } from './engine';
import { idleLockMs } from './idle';
import { describeInstallation } from './SignIn';

export type LiveSheet = Sheet;

type Props = {
  sheet: LiveSheet;
  engine: LiveEngine;
  state: EngineState;
  contact: Contact | null;
  open: (conversationId: string) => void;
  show: (sheet: LiveSheet | null) => void;
};

const titles: Record<LiveSheet, string> = {
  settings: 'Settings',
  contacts: 'Contacts',
  details: 'Chat details',
  expiry: 'Message lifetime',
  check: 'Verify contact',
};

const days = (seconds: number) => {
  const count = Math.round(seconds / 86_400);
  const words = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'];
  return (words[count] ?? String(count)) + (count === 1 ? ' day' : ' days');
};

/** Matches the service's report retention. */
const reportRetentionDays = 30;
/** The service holds a deleted account's username this long, for everyone. */
const usernameHoldDays = 30;

export const lifetimeLabel = `${Math.round(limits.readSeconds / 86_400)}d after read`;

export function LiveDialogs({ sheet, engine, state, contact, open, show }: Props) {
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
            {sheet === 'contacts' && <Contacts engine={engine} state={state} open={open} />}
            {sheet === 'settings' && <Settings engine={engine} state={state} show={show} />}
            {sheet === 'details' && contact && (
              <Details engine={engine} contact={contact} show={show} />
            )}
            {sheet === 'check' && contact && (
              <Check engine={engine} state={state} contact={contact} close={close} />
            )}
            {sheet === 'expiry' && (
              <>
                <View style={styles.codeBox}>
                  <Icon name="timer-outline" size={32} color={colors.accent} />
                  <Text style={shared.title}>{days(limits.readSeconds)} after first read</Text>
                </View>
                <Text style={styles.copy}>
                  A message that nobody reads disappears {days(limits.unreadSeconds)} after the
                  service accepts it. When the recipient first sees it in the open chat, a new timer
                  starts: it disappears for both people {days(limits.readSeconds)} after that first
                  read.
                </Text>
                <Text style={styles.copy}>
                  Turning off read indicators hides the read label. It does not change when a
                  message disappears.
                </Text>
                <Text style={styles.copy}>
                  Because both copies share one timer, someone who notices when a message disappears
                  can still work out when it was first read.
                </Text>
                <Button onPress={close}>Got it</Button>
              </>
            )}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

function Feedback({ text }: { text: string | null }) {
  if (!text) return null;
  return (
    <Text accessibilityLiveRegion="polite" style={styles.feedback}>
      {text}
    </Text>
  );
}

function Section({ title, children }: { title: string } & PropsWithChildren) {
  return (
    <View style={styles.section}>
      <Text role="heading" aria-level={3} style={styles.sectionTitle}>
        {title}
      </Text>
      {children}
    </View>
  );
}

function Row({ contact, children }: { contact: Contact } & PropsWithChildren) {
  return (
    <View style={[shared.row, styles.contact]}>
      <Avatar index={-1} size={36} />
      <Text style={[styles.name, shared.flex]} numberOfLines={1}>
        @{contact.username}
      </Text>
      {children}
    </View>
  );
}

function Small({
  label,
  onPress,
  children,
  danger,
}: { label: string; onPress: () => void; danger?: boolean } & PropsWithChildren) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={({ hovered, pressed }) => [
        styles.small,
        (hovered || pressed) && { backgroundColor: colors.soft },
      ]}
    >
      <Text style={[styles.smallText, danger && { color: colors.fail }]}>{children}</Text>
    </Pressable>
  );
}

function Contacts({
  engine,
  state,
  open,
}: {
  engine: LiveEngine;
  state: EngineState;
  open: (id: string) => void;
}) {
  const [username, setUsername] = useState('');
  const [feedback, setFeedback] = useState<string | null>(null);
  useEffect(() => {
    void engine.refreshContacts();
  }, [engine]);
  const by = (kind: Contact['state']) => state.contacts.filter((c) => c.state === kind);
  const run = async (work: Promise<string | null>, done: string) =>
    setFeedback((await work) ?? done);
  const add = () => {
    const name = username.trim().toLowerCase();
    if (!name) return;
    // Keep what was typed when the request fails, so a typo can be corrected.
    void engine.addContact(name).then((problem) => {
      setFeedback(problem ?? `Request sent to @${name}.`);
      if (!problem) setUsername('');
    });
  };
  return (
    <>
      <Text style={shared.sub}>
        Add someone by their exact username. There is no directory, and a request carries no
        message.
      </Text>
      <View style={[shared.row, styles.addRow]}>
        <TextField
          accessibilityLabel="Username to add"
          placeholder="Exact username"
          placeholderTextColor={colors.muted}
          value={username}
          onChangeText={setUsername}
          autoCapitalize="none"
          autoCorrect={false}
          onSubmitEditing={add}
          style={[styles.input, shared.flex]}
        />
        <Small label="Send contact request" onPress={add}>
          Send request
        </Small>
      </View>
      <Feedback text={feedback} />
      {by('incoming').length > 0 && (
        <Section title="Requests for you">
          {by('incoming').map((contact) => (
            <Row key={contact.conversationId} contact={contact}>
              <Small
                label={`Accept @${contact.username}`}
                onPress={() =>
                  void run(
                    engine.contactAction(contact.conversationId, 'accept'),
                    `You accepted @${contact.username}. Verify each other to start chatting.`,
                  )
                }
              >
                Accept
              </Small>
              <Small
                label={`Decline @${contact.username}`}
                onPress={() =>
                  void run(engine.contactAction(contact.conversationId, 'decline'), 'Declined.')
                }
              >
                Decline
              </Small>
            </Row>
          ))}
        </Section>
      )}
      {by('outgoing').length > 0 && (
        <Section title="Waiting for an answer">
          {by('outgoing').map((contact) => (
            <Row key={contact.conversationId} contact={contact}>
              <Small
                label={`Cancel request to @${contact.username}`}
                onPress={() =>
                  void run(
                    engine.contactAction(contact.conversationId, 'cancel'),
                    'Request cancelled.',
                  )
                }
              >
                Cancel
              </Small>
            </Row>
          ))}
        </Section>
      )}
      <Section title="Contacts">
        {by('accepted').map((contact) => (
          <Row key={contact.conversationId} contact={contact}>
            <Small
              label={`Open chat with @${contact.username}`}
              onPress={() => open(contact.conversationId)}
            >
              Open
            </Small>
          </Row>
        ))}
        {by('accepted').length === 0 && <Text style={shared.sub}>No contacts yet.</Text>}
      </Section>
      {by('blocked').length > 0 && (
        <Section title="Blocked">
          {by('blocked').map((contact) => (
            <Row key={contact.conversationId} contact={contact}>
              <Small
                label={`Unblock @${contact.username}`}
                onPress={() =>
                  void run(engine.contactAction(contact.conversationId, 'unblock'), 'Unblocked.')
                }
              >
                Unblock
              </Small>
            </Row>
          ))}
        </Section>
      )}
    </>
  );
}

const reasons: [ReportReason, string][] = [
  ['spam', 'Spam'],
  ['harassment', 'Harassment'],
  ['impersonation', 'Impersonation'],
  ['other', 'Something else'],
];

function Details({
  engine,
  contact,
  show,
}: {
  engine: LiveEngine;
  contact: Contact;
  show: (sheet: LiveSheet | null) => void;
}) {
  const [feedback, setFeedback] = useState<string | null>(null);
  const [reporting, setReporting] = useState(false);
  const [reason, setReason] = useState<ReportReason | null>(null);
  const blocked = contact.state === 'blocked';
  const favorite = !!engine.getState().favorites[contact.conversationId];
  return (
    <>
      <View style={styles.profile}>
        <Avatar index={-1} size={76} />
        <Text style={shared.title}>@{contact.username}</Text>
        <Text style={shared.sub}>
          {contact.canMessage
            ? 'Verified both ways'
            : contact.iVerified
              ? 'Waiting for them to verify you'
              : 'Not verified yet'}
        </Text>
      </View>
      {!blocked && (
        <Button onPress={() => show('check')}>
          {contact.iVerified ? 'Verify again' : 'Verify contact'}
        </Button>
      )}
      <Button
        quiet
        onPress={() => {
          engine.toggleFavorite(contact.conversationId);
          show(null);
        }}
      >
        {favorite ? 'Remove from favorites' : 'Add to favorites'}
      </Button>
      <Button quiet onPress={() => show('expiry')}>
        Message lifetime
      </Button>
      <Button
        quiet
        label={`${blocked ? 'Unblock' : 'Block'} @${contact.username}`}
        onPress={async () =>
          setFeedback(
            (await engine.contactAction(contact.conversationId, blocked ? 'unblock' : 'block')) ??
              (blocked ? 'Unblocked.' : 'Blocked. They are not told.'),
          )
        }
      >
        {blocked ? 'Unblock' : 'Block'}
      </Button>
      <Text style={shared.sub}>
        {blocked
          ? 'Unblocking lets you chat again. Earlier messages do not come back.'
          : 'Blocking removes your messages with them from this browser now and stops new messages. They are not told. Copies they already have expire on their own schedule.'}
      </Text>
      {!reporting ? (
        <Button
          quiet
          onPress={() => {
            setFeedback(null);
            setReporting(true);
          }}
          label={`Report @${contact.username}`}
        >
          Report
        </Button>
      ) : !reason ? (
        <Section title="Why are you reporting them?">
          {reasons.map(([value, text]) => (
            <Small
              key={value}
              label={`Report for ${text.toLowerCase()}`}
              onPress={() => setReason(value)}
            >
              {text}
            </Small>
          ))}
          <Small label="Cancel report" onPress={() => setReporting(false)}>
            Cancel
          </Small>
        </Section>
      ) : (
        <Section title="Check the report">
          <View accessibilityLabel="Report preview" style={styles.preview}>
            <Text style={styles.copy}>Account: @{contact.username}</Text>
            <Text style={styles.copy}>
              Reason: {reasons.find(([value]) => value === reason)?.[1]}
            </Text>
          </View>
          <Text style={shared.sub}>
            Only this account and reason are sent. No messages, screenshots or other text are
            included, and the report does not say who sent it. Reports are deleted after{' '}
            {days(reportRetentionDays * 86_400)}. Blocking is separate and sends no report.
          </Text>
          <Small
            label="Send report"
            onPress={async () => {
              const chosen = reason;
              setReason(null);
              setReporting(false);
              setFeedback((await engine.report(contact.conversationId, chosen)) ?? 'Report sent.');
            }}
          >
            Send report
          </Small>
          <Small
            label="Cancel report"
            onPress={() => {
              setReason(null);
              setReporting(false);
            }}
          >
            Cancel
          </Small>
        </Section>
      )}
      <Feedback text={feedback} />
    </>
  );
}

function Check({
  engine,
  state,
  contact,
  close,
}: {
  engine: LiveEngine;
  state: EngineState;
  contact: Contact;
  close: () => void;
}) {
  const [feedback, setFeedback] = useState<string | null>(null);
  const verification = state.verifications[contact.cryptoUserId];
  const note = state.verifyNotes[contact.conversationId];
  const who = '@' + contact.username;
  const act = (work: () => Promise<unknown>) => {
    setFeedback(null);
    work().catch(() => setFeedback('That did not work. Try again.'));
  };
  const start = () =>
    act(async () => setFeedback(await engine.startVerification(contact.conversationId)));
  if (state.crypto !== 'ready')
    return (
      <Text style={styles.copy}>
        Encrypted chat is unavailable in this browser, so verification cannot start.
      </Text>
    );
  const held = Boolean(state.held[contact.conversationId]);
  const status = held
    ? `Compare again with ${who} to keep chatting. Messages wait until then.`
    : contact.canMessage
      ? 'You have verified each other.'
      : contact.iVerified
        ? `You verified ${who}. Waiting for them to verify you.`
        : contact.theyVerified
          ? `${who} verified you. Compare the code to finish.`
          : 'Chatting starts after you both verify each other.';
  const v = verification;
  return (
    <>
      <Text style={styles.copy}>
        Compare the emoji with {who} in person or on a call you trust. Both of you must confirm a
        match.
      </Text>
      <Text accessibilityLiveRegion="polite" style={shared.sub}>
        {status}
      </Text>
      {note && <Feedback text={note} />}
      {(!v || v.state === 'done' || v.state === 'cancelled') && (
        <>
          {v?.state === 'done' && !note && <Text style={styles.copy}>The emoji matched.</Text>}
          {v?.state === 'cancelled' && (
            <Text style={styles.copy}>
              {v.cancelCode === 'm.mismatched_sas'
                ? 'The emoji did not match. Chat stays locked. Try again only when you can compare directly.'
                : 'Verification was cancelled.'}
            </Text>
          )}
          {!contact.canMessage || held || v?.state === 'cancelled' ? (
            <Button onPress={start} label={`Start verification with ${who}`}>
              {v ? 'Start again' : 'Start verification'}
            </Button>
          ) : (
            <>
              <Button onPress={close}>Done</Button>
              <Button quiet onPress={start} label={`Start verification with ${who}`}>
                Compare again
              </Button>
            </>
          )}
        </>
      )}
      {v?.state === 'requested' && v.incoming && (
        <>
          <Text style={styles.copy}>{who} wants to verify with you.</Text>
          <Button onPress={() => act(() => v.accept())} label={`Accept verification from ${who}`}>
            Accept verification
          </Button>
          <Button quiet onPress={() => act(() => v.cancel())}>
            Decline
          </Button>
        </>
      )}
      {v?.state === 'requested' && !v.incoming && (
        <>
          <Text style={styles.copy}>Waiting for {who} to accept. Ask them to open this chat.</Text>
          <Button quiet onPress={() => act(() => v.cancel())}>
            Cancel verification
          </Button>
        </>
      )}
      {v?.state === 'ready' && (
        <>
          <Text style={styles.copy}>Preparing the comparison…</Text>
          <Button quiet onPress={() => act(() => v.cancel())}>
            Cancel verification
          </Button>
        </>
      )}
      {(v?.state === 'comparing' || v?.state === 'waiting') && (
        <>
          <View style={styles.codeBox} accessibilityLabel="Emoji to compare" accessible>
            <View style={[shared.row, styles.emojiRow]}>
              {(v.emoji ?? []).map((item, i) => (
                <View key={i} style={styles.emoji}>
                  <Text style={styles.symbol}>{item.symbol}</Text>
                  <Text style={styles.description}>{item.description}</Text>
                </View>
              ))}
            </View>
            {v.decimals && <Text style={styles.code}>{v.decimals.join(' ')}</Text>}
          </View>
          {v.state === 'comparing' ? (
            <>
              <Button onPress={() => act(() => v.confirmMatch())}>They match</Button>
              <Button quiet onPress={() => act(() => v.reportMismatch())}>
                They don’t match
              </Button>
            </>
          ) : (
            <>
              <Text accessibilityLiveRegion="polite" style={styles.copy}>
                Waiting for {who} to confirm…
              </Text>
              <Button quiet onPress={() => act(() => v.cancel())}>
                Cancel verification
              </Button>
            </>
          )}
        </>
      )}
      <Feedback text={feedback} />
    </>
  );
}

function Settings({
  engine,
  state,
  show,
}: {
  engine: LiveEngine;
  state: EngineState;
  show: (sheet: LiveSheet | null) => void;
}) {
  const [feedback, setFeedback] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const account = state.account;
  if (!account) return null;
  return (
    <>
      <View style={[shared.row, styles.owner]}>
        <Avatar index={-1} size={50} />
        <View style={shared.flex}>
          <Text style={styles.name}>@{account.username}</Text>
          <Text style={shared.sub}>This is {describeInstallation(account.installation)}.</Text>
        </View>
      </View>
      <View style={[shared.row, styles.toggle]}>
        <View style={shared.flex}>
          <Text style={styles.name}>Read indicators</Text>
          <Text style={shared.sub}>Hide read labels without changing when a message expires.</Text>
        </View>
        <Flip
          label="Read indicators"
          value={state.readIndicators}
          onChange={async (value) => setFeedback(await engine.setReadIndicators(value))}
        />
      </View>
      <ThemeSetting />
      <Button quiet onPress={() => show('expiry')}>
        How expiry works
      </Button>
      <Button quiet onPress={() => void engine.lock()}>
        Lock now
      </Button>
      <Text style={shared.sub}>
        Messages and keys in this browser are encrypted with your passphrase. CryptoChat locks when
        you close or reload it, and after {idleLockMs / 60_000} minutes without use. New messages
        arrive once you unlock it.
      </Text>
      <Button onPress={async () => setFeedback(await engine.signOut())}>Sign out</Button>
      <Text style={shared.sub}>
        Signing out ends this installation and removes messages stored in this browser.
      </Text>
      {!confirmDelete ? (
        <Button quiet onPress={() => setConfirmDelete(true)}>
          Delete account
        </Button>
      ) : (
        <>
          <Text style={styles.copy}>
            Delete @{account.username}? The service removes your account, contacts, sign-in codes
            and every message it still holds, and this browser removes its copies. Your contacts’
            apps remove your conversation when they next connect, but copies they saved outside
            CryptoChat stay. Reports you made stay, without your name, until they are deleted after{' '}
            {days(reportRetentionDays * 86_400)}. Nobody, you included, can register @
            {account.username} again for {days(usernameHoldDays * 86_400)}. This cannot be undone.
          </Text>
          <Button onPress={async () => setFeedback(await engine.deleteAccount())}>
            Delete account permanently
          </Button>
          <Button quiet onPress={() => setConfirmDelete(false)}>
            Keep account
          </Button>
        </>
      )}
      <Feedback text={feedback} />
    </>
  );
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.scrim,
    padding: 18,
  },
  card: {
    maxWidth: 440,
    width: '100%',
    maxHeight: '90%',
    backgroundColor: colors.surface,
    borderRadius: 23,
    overflow: 'hidden',
    boxShadow: `0 20px 76px ${colors.shadow}`,
  },
  top: {
    minHeight: 64,
    paddingHorizontal: 18,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderColor: colors.line,
  },
  body: { padding: 20, gap: 13 },
  profile: { alignItems: 'center', gap: 5, paddingBottom: 8 },
  copy: { fontSize: 15, lineHeight: 22, color: colors.ink },
  preview: { gap: 4, padding: 12, borderRadius: 12, backgroundColor: colors.canvas },
  toggle: { gap: 14, paddingVertical: 7 },
  name: { fontSize: 16, fontWeight: '600', color: colors.ink, marginBottom: 3 },
  owner: { gap: 12, borderBottomWidth: 1, borderColor: colors.line, paddingBottom: 18 },
  contact: { gap: 8, paddingVertical: 4 },
  section: { gap: 6, paddingTop: 6 },
  sectionTitle: { fontSize: 14, fontWeight: '700', color: colors.muted },
  addRow: { gap: 8 },
  input: {
    minHeight: 44,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.field,
    paddingHorizontal: 12,
    fontSize: 15,
    color: colors.ink,
  },
  small: {
    minHeight: 36,
    paddingHorizontal: 12,
    borderRadius: 18,
    justifyContent: 'center',
    backgroundColor: colors.tint,
  },
  smallText: { fontSize: 14, fontWeight: '600', color: colors.accent },
  feedback: { fontSize: 14, lineHeight: 20, color: colors.ink },
  codeBox: {
    alignItems: 'center',
    gap: 8,
    padding: 17,
    backgroundColor: colors.tint,
    borderRadius: 16,
  },
  emojiRow: { flexWrap: 'wrap', justifyContent: 'center', gap: 10 },
  emoji: { alignItems: 'center', width: 64 },
  symbol: { fontSize: 30 },
  description: { fontSize: 11, color: colors.muted, textAlign: 'center' },
  code: { fontSize: 22, fontWeight: '600', letterSpacing: 3, color: colors.ink },
});
