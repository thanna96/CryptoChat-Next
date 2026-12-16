import type { Conversation } from '@cryptochat/contracts';
import { useEffect, useReducer, useRef, useState } from 'react';
import {
  KeyboardAvoidingView,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  type TextInputInstance,
  useWindowDimensions,
  View,
  type ViewInstance,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { syncPanelFocus } from '../platform/viewport';
import { Dialogs, type Sheet } from '../components/Dialogs';
import { Inbox } from '../components/Inbox';
import { Rail } from '../components/Rail';
import { Thread, type ThreadTool } from '../components/Thread';
import { colors, Icon, shared } from '../components/ui';
import { createDemo, reduceDemo, type Filter } from '../features/demo';
import { focusThread, restoreFocus, useFocusOnRemoval, useShortcuts } from '../platform/keyboard';

function DemoHome() {
  const { width, height, fontScale } = useWindowDimensions();
  const compact = width < 820 || width / fontScale < 720;
  const [demo, dispatch] = useReducer(reduceDemo, undefined, () => createDemo(Date.now()));
  const [selected, select] = useState<{ id: string; preserveFocus?: boolean } | null>(null);
  const [query, search] = useState('');
  const [filter, setFilter] = useState<Filter>('All');
  const [sheet, show] = useState<Sheet | null>(null);
  const [tool, setTool] = useState<ThreadTool>(null);
  useEffect(syncPanelFocus, [width, height, tool?.type]);
  const current =
    demo.conversations.find((c) => c.id === (selected?.id ?? 'maya')) ?? demo.conversations[0]!;
  const threadHeader = useRef<ViewInstance>(null);
  const composer = useRef<TextInputInstance>(null);
  const searchBox = useRef<TextInputInstance>(null);
  const reconnectButton = useFocusOnRemoval(compact && !selected ? searchBox : threadHeader);
  const rows = useRef(new Map<string, ViewInstance>());
  const backTo = useRef<string | null>(null);
  const previousView = useRef({ selected, sheet });

  function open(person: Conversation) {
    setTool(null);
    // Reopening the same person after a sample match is a new selection too.
    select({ id: person.id });
    show(null);
    dispatch({ type: 'open', id: person.id });
  }

  // A closing dialog restores its trigger after layout. Move focus after its cleanup.
  useEffect(() => {
    const last = previousView.current;
    previousView.current = { selected, sheet };
    if (sheet) return;
    if (!selected) {
      // A resize can remove the dialog trigger. Leave any restored focus alone.
      if (last.sheet) focusThread(rows.current.get(current.id) ?? searchBox.current, true);
      return;
    }
    const draft = compact ? null : composer.current;
    focusThread(
      draft ?? threadHeader.current,
      last.selected === selected || selected.preserveFocus,
    );
  }, [selected, compact, sheet, current.id]);

  function back() {
    setTool(null);
    backTo.current = current.id;
    select(null);
  }

  function focusRow(id: string) {
    const previous = rows.current.get(id);
    if (previous) restoreFocus(previous);
    else searchBox.current?.focus();
  }

  useEffect(() => {
    if (!selected && backTo.current) {
      focusRow(backTo.current);
      backTo.current = null;
    }
  }, [selected]);

  function inbox() {
    setTool(null);
    search('');
    setFilter('All');
    if (compact) select(null);
    requestAnimationFrame(() => searchBox.current?.focus());
  }

  useShortcuts(
    inbox,
    () => {
      if (tool) {
        setTool(null);
        focusThread(composer.current);
      } else if (compact && selected) back();
      else if (query) search('');
      else focusRow(current.id);
    },
    sheet === null,
  );

  function reset() {
    dispatch({ type: 'reset', now: Date.now() });
    select(null);
    show(null);
    inbox();
  }

  return (
    <SafeAreaView style={styles.root}>
      <KeyboardAvoidingView
        role="main"
        aria-hidden={sheet !== null}
        style={styles.shell}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        {!compact && (
          <Rail settings={() => show('settings')} contacts={() => show('contacts')} inbox={inbox} />
        )}
        <View style={shared.flex}>
          <View style={[shared.row, styles.notice]}>
            <Icon name="flask-outline" size={14} color={colors.accent} />
            <Text style={styles.noticeText}>
              <Text style={styles.brand}>{compact ? 'Local demo' : 'CryptoChat demo'}</Text> ·
              Nothing is sent or encrypted.
            </Text>
          </View>
          {demo.offline && (
            <View style={[shared.row, styles.offline]}>
              <Text accessibilityLiveRegion="polite" style={styles.noticeText}>
                Simulating offline
              </Text>
              <Pressable
                ref={reconnectButton}
                accessibilityRole="button"
                accessibilityLabel="Reconnect demo"
                onPress={() => dispatch({ type: 'connection' })}
                hitSlop={6}
              >
                <Text style={styles.reconnect}>Reconnect</Text>
              </Pressable>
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
                  demo={demo}
                  activeId={compact ? undefined : current.id}
                  compact={compact}
                  query={query}
                  filter={filter}
                  searchRef={searchBox}
                  rowRef={(id, element) => {
                    if (element) rows.current.set(id, element);
                    else rows.current.delete(id);
                  }}
                  open={open}
                  onSearch={search}
                  onFilter={setFilter}
                  onNewChat={() => show('contacts')}
                  onSettings={() => show('settings')}
                />
              </View>
            )}
            {(!compact || selected) && (
              <View
                key={current.id}
                style={shared.flex}
                // When narrowing, keep the default chat only if the user entered it.
                onFocus={
                  Platform.OS === 'web' && !selected
                    ? () => select({ id: current.id, preserveFocus: true })
                    : undefined
                }
              >
                <Thread
                  person={current}
                  compact={compact}
                  demo={demo}
                  dispatch={dispatch}
                  show={show}
                  back={back}
                  headerRef={threadHeader}
                  input={composer}
                  tool={tool}
                  setTool={setTool}
                />
              </View>
            )}
          </View>
        </View>
      </KeyboardAvoidingView>
      {sheet && (
        <Dialogs
          sheet={sheet}
          person={current}
          demo={demo}
          dispatch={dispatch}
          open={open}
          show={show}
          reset={reset}
        />
      )}
    </SafeAreaView>
  );
}

/**
 * `EXPO_PUBLIC_CRYPTOCHAT_MODE` is inlined at build time. The default build keeps the synthetic
 * demo and never loads the live client.
 */
const Home: () => React.JSX.Element =
  process.env.EXPO_PUBLIC_CRYPTOCHAT_MODE === 'live'
    ? // eslint-disable-next-line @typescript-eslint/no-require-imports
      (require('../live/LiveApp') as typeof import('../live/LiveApp')).LiveApp
    : DemoHome;
export default Home;

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.white },
  shell: { flexDirection: 'row', flex: 1 },
  workspace: { flex: 1, flexDirection: 'row', minHeight: 0 },
  list: { borderRightWidth: 1, borderColor: colors.border },
  notice: {
    minHeight: 33,
    paddingVertical: 6,
    paddingHorizontal: 9,
    justifyContent: 'center',
    backgroundColor: '#E9F6F1',
    gap: 6,
  },
  noticeText: {
    fontSize: 12,
    lineHeight: 17,
    color: '#345B53',
    flexShrink: 1,
    textAlign: 'center',
  },
  brand: { fontWeight: '700' },
  offline: {
    minHeight: 36,
    padding: 7,
    backgroundColor: '#FFF3D6',
    justifyContent: 'center',
    gap: 12,
  },
  reconnect: { fontSize: 14, fontWeight: '700', color: colors.pressed },
});
