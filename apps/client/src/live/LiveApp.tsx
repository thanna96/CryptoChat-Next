import type { Conversation } from '@cryptochat/contracts';
import type { CodePurpose } from '@cryptochat/contracts/live';
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
} from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  StyleSheet,
  Text,
  type TextInputInstance,
  useWindowDimensions,
  View,
  type ViewInstance,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Inbox } from '../components/Inbox';
import { Rail } from '../components/Rail';
import { Thread, type ThreadTool } from '../components/Thread';
import { Avatar, Button, colors, shared } from '../components/ui';
import type { Action } from '../features/demo';
import type { Filter } from '../features/demo';
import { createCryptoPort } from '../platform/crypto';
import { openKv, pendingWipe } from '../platform/storage';
import { useActiveTab } from '../platform/tabs';
import { apiBase, createApi } from './api';
import { LiveEngine, type EngineState } from './engine';
import { wording } from './deployment';
import { LiveDialogs, type LiveSheet } from './LiveDialogs';
import { droppedCount, droppedSummary, toView } from './model';
import { Landing } from './Landing';
import { SignIn, Unlock } from './SignIn';
import { useIdleLock } from './idle';

const base = apiBase(process.env.EXPO_PUBLIC_CRYPTOCHAT_API);
const mailPage = base.replace(/\/api$/, '') + '/dev/mail';

/** The live build: one active tab per profile, sign-in, then the messenger. */
export function LiveApp() {
  const role = useActiveTab();
  return (
    <SafeAreaView style={styles.root}>
      {role === 'active' ? (
        <Engine />
      ) : role === 'checking' ? (
        <Loading />
      ) : (
        <Message
          title={
            role === 'other-tab' ? 'CryptoChat is open in another tab' : 'Browser not supported'
          }
        >
          {role === 'other-tab'
            ? 'Only one tab can use encrypted chat at a time. Close the other tab, or keep using it. This tab takes over when the other one closes.'
            : 'This browser cannot coordinate tabs safely. Use a current version of Chrome, Edge, Firefox or Safari.'}
        </Message>
      )}
    </SafeAreaView>
  );
}

function Loading() {
  return (
    <View style={[shared.flex, styles.centered]}>
      <ActivityIndicator color={colors.accent} accessibilityLabel="Loading" />
    </View>
  );
}

function Message({ title, children }: { title: string; children: string }) {
  return (
    <View style={[shared.flex, styles.centered]}>
      <View style={styles.messageCard}>
        <Text role="heading" aria-level={1} style={shared.title}>
          {title}
        </Text>
        <Text style={shared.sub}>{children}</Text>
      </View>
    </View>
  );
}

function Engine() {
  const [engine, setEngine] = useState<LiveEngine | null>(null);
  const [failure, setFailure] = useState(false);
  useEffect(() => {
    let created: LiveEngine | null = null;
    let cancelled = false;
    void openKv()
      .then(async ({ kv, vault }) => {
        if (cancelled) return;
        created = new LiveEngine({
          api: (session, state) => createApi({ base, session, state }),
          kv,
          vault,
          port: createCryptoPort(),
          wipe: pendingWipe,
          reload: () => window.location.reload(),
        });
        await created.start();
        if (!cancelled) setEngine(created);
      })
      .catch(() => setFailure(true));
    return () => {
      cancelled = true;
      created?.stop();
    };
  }, []);
  if (failure)
    return (
      <Message title="Local storage unavailable">
        CryptoChat needs IndexedDB and a secure connection in this browser profile. Private windows
        may block it.
      </Message>
    );
  if (!engine) return <Loading />;
  return <Session engine={engine} />;
}

function Session({ engine }: { engine: LiveEngine }) {
  const state = useSyncExternalStore(engine.subscribe, engine.getState);
  const signInApi = useMemo(() => createApi({ base }), []);
  useEffect(() => {
    if (typeof document === 'undefined') return;
    // A read needs a visible tab that has focus, so a thread left open behind another window
    // does not count.
    const update = () =>
      engine.setVisible(document.visibilityState === 'visible' && document.hasFocus());
    const online = () => engine.reconnect();
    document.addEventListener('visibilitychange', update);
    window.addEventListener('pageshow', update);
    window.addEventListener('focus', update);
    window.addEventListener('blur', update);
    window.addEventListener('online', online);
    update();
    return () => {
      document.removeEventListener('visibilitychange', update);
      window.removeEventListener('pageshow', update);
      window.removeEventListener('focus', update);
      window.removeEventListener('blur', update);
      window.removeEventListener('online', online);
    };
  }, [engine]);
  useIdleLock(engine, state.phase === 'ready');
  if (state.phase === 'loading' || state.locking) return <Loading />;
  if (state.phase === 'signed-out')
    return (
      <SignedOut
        api={signInApi}
        notice={state.notice}
        onEnrolled={(enrollment, passphrase) => engine.signedIn(enrollment, passphrase)}
      />
    );
  if (state.phase === 'locked')
    return (
      <Unlock
        unlock={(passphrase) => engine.unlock(passphrase)}
        forget={() => engine.forgetPassphrase()}
      />
    );
  if (state.waiting) return <Loading />;
  return <Messenger engine={engine} state={state} />;
}

/** The landing page, then sign-in. A browser that was just signed out is told why at once. */
function SignedOut({
  api,
  notice,
  onEnrolled,
}: Pick<ComponentProps<typeof SignIn>, 'api' | 'notice' | 'onEnrolled'>) {
  const [purpose, setPurpose] = useState<CodePurpose | null>(notice ? 'sign-in' : null);
  if (!purpose) return <Landing start={setPurpose} />;
  return (
    <SignIn
      api={api}
      mailPage={mailPage}
      notice={notice}
      purpose={purpose}
      onPurpose={setPurpose}
      onBack={() => setPurpose(null)}
      onEnrolled={onEnrolled}
    />
  );
}

function Messenger({ engine, state }: { engine: LiveEngine; state: EngineState }) {
  const { width, fontScale } = useWindowDimensions();
  const compact = width < 820 || width / fontScale < 720;
  const view = toView({ ...state, now: engine.now() });
  const [selected, select] = useState<string | null>(null);
  const [query, search] = useState('');
  const [filter, setFilter] = useState<Filter>('All');
  const [sheet, show] = useState<LiveSheet | null>(null);
  const [tool, setTool] = useState<ThreadTool>(null);
  const threadHeader = useRef<ViewInstance>(null);
  const composer = useRef<TextInputInstance>(null);
  const searchBox = useRef<TextInputInstance>(null);
  const current: Conversation | undefined =
    view.conversations.find((c) => c.id === selected) ??
    (compact ? undefined : view.conversations[0]);
  const contact = state.contacts.find((c) => c.conversationId === current?.id) ?? null;
  const threadShown = !!current && (!compact || !!selected);
  // A chat that is not verified yet asks for this in its own place. An open one has to say so here.
  const asking = state.contacts.find((c) => {
    const verification = state.verifications[c.cryptoUserId];
    return (
      verification?.incoming &&
      verification.state === 'requested' &&
      view.conversations.some((thread) => thread.id === c.conversationId && thread.checked)
    );
  });
  const viewing = threadShown && !sheet ? current!.id : null;

  useEffect(() => {
    engine.setViewing(viewing);
  }, [engine, viewing, state.version]);

  function open(id: string) {
    setTool(null);
    select(id);
    show(null);
  }

  function dispatch(action: Action) {
    switch (action.type) {
      case 'draft':
        engine.setDraft(action.id, action.text.slice(0, 2000).replace(/[\uD800-\uDBFF]$/u, ''));
        return;
      case 'send':
        void engine.send(action.id);
        return;
      case 'retry':
        void engine.retry(action.messageId);
        return;
      case 'favorite':
        engine.toggleFavorite(action.id);
        return;
    }
  }

  const inbox = () => {
    setTool(null);
    search('');
    setFilter('All');
    if (compact) select(null);
  };

  return (
    <>
      <KeyboardAvoidingView
        role="main"
        aria-hidden={sheet !== null}
        style={styles.shell}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        {!compact && (
          <Rail
            settings={() => show('settings')}
            contacts={() => show('contacts')}
            inbox={inbox}
            profileLabel={'Your profile, @' + (state.account?.username ?? '')}
          />
        )}
        <View style={shared.flex}>
          {state.offline && (
            <View style={[shared.row, styles.offline]}>
              <Text accessibilityLiveRegion="polite" style={styles.statusText}>
                Offline · Messages wait in the queue and send when {wording.service} answers.
              </Text>
            </View>
          )}
          {state.alert && (
            <View style={[shared.row, styles.offline]}>
              <Text role="alert" style={styles.statusText}>
                {state.alert}
              </Text>
            </View>
          )}
          {asking && (
            <View style={[shared.row, styles.offline]}>
              <Text accessibilityLiveRegion="polite" style={styles.statusText}>
                @{asking.username} asks to verify each other again. Your messages may wait until you
                do.
              </Text>
              <Button
                small
                label={`Accept verification from @${asking.username}`}
                onPress={() => {
                  open(asking.conversationId);
                  show('check');
                  void state.verifications[asking.cryptoUserId]?.accept();
                }}
              >
                Verify again
              </Button>
            </View>
          )}
          {state.crypto === 'unavailable' && (
            <View style={[shared.row, styles.offline]}>
              <Text accessibilityLiveRegion="polite" style={styles.statusText}>
                Encrypted chat is unavailable in this browser. Contacts work, but messages cannot be
                sent or read.
              </Text>
            </View>
          )}
          <View style={styles.workspace}>
            {(!compact || !selected) && (
              <View
                style={
                  compact
                    ? shared.flex
                    : [
                        styles.list,
                        { width: Math.min(386, Math.max(318, Math.round(width * 0.267))) },
                      ]
                }
              >
                <Inbox
                  demo={view}
                  activeId={compact ? undefined : current?.id}
                  compact={compact}
                  query={query}
                  filter={filter}
                  searchRef={searchBox}
                  rowRef={() => {}}
                  open={(thread) => open(thread.id)}
                  onSearch={search}
                  onFilter={setFilter}
                  onNewChat={() => show('contacts')}
                  onSettings={() => show('settings')}
                  emptyText="No chats yet. Use New chat to add someone by username."
                />
              </View>
            )}
            {threadShown && current ? (
              <View key={current.id} style={shared.flex}>
                <Thread
                  person={current}
                  compact={compact}
                  demo={view}
                  dispatch={dispatch}
                  show={show}
                  back={() => select(null)}
                  headerRef={threadHeader}
                  input={composer}
                  tool={tool}
                  setTool={setTool}
                  onPresented={(ids) => engine.setPresented(current.id, ids)}
                  pending={
                    contact && (
                      <Pending
                        engine={engine}
                        state={state}
                        conversationId={contact.conversationId}
                        show={show}
                      />
                    )
                  }
                />
              </View>
            ) : (
              !compact && (
                <View style={[shared.flex, styles.centered, styles.empty]}>
                  <Text style={shared.sub}>Add a contact to start chatting.</Text>
                  <Button onPress={() => show('contacts')}>New chat</Button>
                </View>
              )
            )}
          </View>
        </View>
      </KeyboardAvoidingView>
      {sheet && (
        <LiveDialogs
          sheet={sheet}
          engine={engine}
          state={state}
          contact={contact}
          open={open}
          show={show}
        />
      )}
    </>
  );
}

/** Why a conversation cannot chat yet, with the next step. */
function Pending({
  engine,
  state,
  conversationId,
  show,
}: {
  engine: LiveEngine;
  state: EngineState;
  conversationId: string;
  show: (sheet: LiveSheet) => void;
}) {
  const contact = state.contacts.find((c) => c.conversationId === conversationId);
  if (!contact) return null;
  const who = '@' + contact.username;
  const verification = state.verifications[contact.cryptoUserId];
  const incoming =
    verification?.incoming &&
    (verification.state === 'requested' || verification.state === 'ready');
  const active =
    verification &&
    verification.state !== 'done' &&
    verification.state !== 'cancelled' &&
    !incoming;
  const changed = state.held[conversationId] || state.peers[contact.cryptoUserId]?.changed;
  const paused = Boolean(state.pinConflicts[conversationId]);
  const dropped = paused ? 0 : droppedCount(state.messages, conversationId, engine.now());
  let title = `Verify ${who} first`;
  let body = 'Chatting starts after both of you verify each other.';
  if (paused) {
    title = `Chat with ${who} is paused`;
    body =
      'The service sent different account details for this conversation than before. This browser no longer sends or shows messages in it.';
  } else if (contact.state === 'blocked') {
    title = `You blocked ${who}`;
    body = 'Unblock them from chat details to chat again.';
  } else if (state.crypto === 'unavailable') {
    title = 'Encrypted chat unavailable';
    body = 'This browser cannot run the encryption needed to chat.';
  } else if (changed) {
    title = `${who} needs a fresh verification`;
    body = 'Their security identity changed. Messages stay held until you both verify again.';
  } else if (contact.iVerified && !contact.theyVerified) {
    body = `You verified ${who}. Chatting starts after they verify you too.`;
  } else if (!contact.iVerified && contact.theyVerified) {
    body = `${who} verified you. Chatting starts after you verify them too.`;
  }
  return (
    <>
      <Avatar index={-1} size={76} />
      <Text role="heading" aria-level={2} style={shared.title}>
        {title}
      </Text>
      <Text style={styles.explanation}>{body}</Text>
      {dropped > 0 && (
        <Text role="status" style={styles.explanation}>
          {droppedSummary(dropped)}
        </Text>
      )}
      {paused ? null : contact.state === 'blocked' ? (
        <Button onPress={() => show('details')}>Chat details</Button>
      ) : state.crypto !== 'ready' ? null : incoming ? (
        <Button
          label={`Accept verification from ${who}`}
          onPress={() => {
            show('check');
            if (verification.state === 'requested') void verification.accept();
          }}
        >
          Accept verification
        </Button>
      ) : active ? (
        <Button onPress={() => show('check')}>Continue verification</Button>
      ) : (
        <Button
          label={`Start verification with ${who}`}
          onPress={() => {
            show('check');
            void engine.startVerification(conversationId);
          }}
        >
          Start verification
        </Button>
      )}
    </>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.surface },
  shell: { flexDirection: 'row', flex: 1 },
  workspace: { flex: 1, flexDirection: 'row', minHeight: 0 },
  list: { borderRightWidth: 1, borderColor: colors.line },
  centered: { alignItems: 'center', justifyContent: 'center', padding: 22, gap: 12 },
  empty: { backgroundColor: colors.canvas },
  messageCard: { maxWidth: 420, gap: 10 },
  statusText: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: '500',
    color: colors.warnInk,
    flexShrink: 1,
    textAlign: 'center',
  },
  offline: {
    minHeight: 36,
    padding: 7,
    backgroundColor: colors.warnBack,
    justifyContent: 'center',
    gap: 12,
  },
  explanation: { ...shared.sub, textAlign: 'center', maxWidth: 320, marginBottom: 6 },
});
