import type { Conversation } from '@cryptochat/contracts';
import { useRef, type Dispatch, type ReactNode, type Ref, type RefObject } from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  type TextInputInstance,
  useWindowDimensions,
  View,
  type ViewInstance,
} from 'react-native';
import type { Action, Demo } from '../features/demo';
import { focusNewSearch } from '../platform/keyboard';
import { Composer } from './Composer';
import type { Sheet } from './Dialogs';
import { Messages } from './Messages';
import { Avatar, Button, colors, Icon, Search, shared, Tool } from './ui';

export type ThreadTool = { type: 'search'; query: string } | { type: 'emoji' } | null;

type Props = {
  compact: boolean;
  person: Conversation;
  demo: Demo;
  dispatch: Dispatch<Action>;
  show: (sheet: Sheet) => void;
  back: () => void;
  headerRef: Ref<ViewInstance>;
  input: RefObject<TextInputInstance | null>;
  tool: ThreadTool;
  setTool: (tool: ThreadTool) => void;
  /** Replaces the sample verification prompt for a conversation that cannot chat yet. */
  pending?: ReactNode;
  /** Receives the IDs of messages actually on screen. */
  onPresented?: (ids: string[]) => void;
};

export function Thread({
  compact,
  person,
  demo,
  dispatch,
  show,
  back,
  headerRef,
  input,
  tool,
  setTool,
  pending,
  onPresented,
}: Props) {
  const { width, fontScale } = useWindowDimensions();
  const narrow = width / fontScale < 365;
  const iconTimer = compact || width < 960;
  const searching = tool?.type === 'search';
  const query = searching ? tool.query : '';
  const search = useRef<TextInputInstance>(null);
  const searchButton = useRef<ViewInstance>(null);
  const { id } = person;
  return (
    <View id="chat-thread" style={[shared.flex, styles.panel]}>
      <View style={[shared.row, styles.header, compact && styles.smallHeader]}>
        {compact && <Tool label="Back to chats" icon="chevron-back" size={25} onPress={back} />}
        <Pressable
          ref={headerRef}
          accessibilityRole="button"
          accessibilityHint="Chat details"
          onPress={() => show('details')}
          style={[shared.row, shared.flex, styles.who]}
        >
          <Avatar size={narrow ? 32 : compact ? 38 : 45} index={person.portrait} />
          <View style={shared.flex}>
            <View style={[shared.row, styles.name]}>
              <Text
                role="heading"
                aria-level={compact ? 1 : 2}
                style={[shared.title, styles.heading, compact && { fontSize: 16 }]}
                numberOfLines={2}
              >
                {person.name}
              </Text>
              {person.checked && <Icon name="checkmark-circle" color={colors.accent} size={16} />}
            </View>
            <Text style={styles.username} numberOfLines={1}>
              {person.checked ? '@' + person.username : 'Verify before messaging'}
            </Text>
          </View>
        </Pressable>
        {!iconTimer && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="7d after read, message lifetime"
            onPress={() => show('expiry')}
            style={({ hovered, pressed }) => [
              shared.row,
              styles.timer,
              (hovered || pressed) && { backgroundColor: colors.mint },
            ]}
          >
            <Icon name="timer-outline" size={17} />
            <Text style={styles.timerText}>7d after read</Text>
          </Pressable>
        )}
        {iconTimer && (
          <Tool label="Message lifetime" icon="timer-outline" onPress={() => show('expiry')} />
        )}
        {person.checked && (
          <Tool
            label="Search this chat"
            icon="search-outline"
            buttonRef={searchButton}
            onPress={() => {
              setTool(searching ? null : { type: 'search', query: '' });
              if (!searching) focusNewSearch(search);
            }}
          />
        )}
        {!narrow && (
          <Tool label="Chat options" icon="ellipsis-horizontal" onPress={() => show('details')} />
        )}
      </View>
      {searching && (
        <View id="chat-thread-search" style={styles.search}>
          <Search
            inputRef={search}
            value={query}
            onChange={(value) => setTool({ type: 'search', query: value })}
            placeholder="Search this conversation"
            returnFocusRef={searchButton}
            onClose={() => setTool(null)}
          />
        </View>
      )}
      {person.checked ? (
        <>
          <Messages
            person={person}
            receipts={demo.readIndicators}
            query={query}
            compact={compact}
            retry={(messageId) => dispatch({ type: 'retry', id, messageId })}
            onPresented={onPresented}
          />
          <Composer
            input={input}
            showEmoji={tool?.type === 'emoji'}
            setEmoji={(visible) => setTool(visible ? { type: 'emoji' } : null)}
            draft={demo.drafts[id] ?? ''}
            change={(text) => dispatch({ type: 'draft', id, text })}
            send={() => {
              dispatch({ type: 'send', id, now: Date.now() });
              setTool(null);
            }}
            compact={compact}
          />
        </>
      ) : (
        <ScrollView style={shared.flex} contentContainerStyle={styles.pending}>
          {pending ?? (
            <>
              <Avatar index={person.portrait} size={76} />
              <Text role="heading" aria-level={compact ? 1 : 2} style={shared.title}>
                Verify {person.name} first
              </Text>
              <Text style={styles.explanation}>
                Practice comparing a code before opening the sample conversation.
              </Text>
              <Button onPress={() => show('check')}>Verify contact</Button>
            </>
          )}
        </ScrollView>
      )}
    </View>
  );
}
const styles = StyleSheet.create({
  panel: { backgroundColor: colors.canvas },
  header: {
    paddingHorizontal: 25,
    paddingVertical: 16,
    minHeight: 82,
    backgroundColor: colors.white,
    borderBottomWidth: 1,
    borderColor: colors.border,
  },
  smallHeader: { paddingLeft: 2, paddingRight: 6, paddingVertical: 10, minHeight: 66 },
  who: { gap: 12 },
  name: { gap: 5 },
  heading: { flexShrink: 1 },
  username: { color: colors.muted, fontSize: 13, marginTop: 3 },
  timer: {
    borderRadius: 22,
    minHeight: 36,
    paddingHorizontal: 12,
    gap: 6,
    backgroundColor: colors.pale,
    marginRight: 12,
  },
  timerText: { fontSize: 13, color: colors.muted, fontWeight: '500' },
  pending: { flexGrow: 1, padding: 22, gap: 12, alignItems: 'center', justifyContent: 'center' },
  explanation: { ...shared.sub, textAlign: 'center', maxWidth: 290, marginBottom: 6 },
  search: { paddingVertical: 10, paddingHorizontal: 20, backgroundColor: colors.white },
});
