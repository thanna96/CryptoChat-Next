import type { Conversation, SampleMessage } from '@cryptochat/contracts';
import { useLayoutEffect, useRef, type RefObject } from 'react';
import {
  Platform,
  Pressable,
  ScrollView,
  type ScrollViewInstance,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { clockTime, dayLabel } from '../features/presentation';
import { useFocusOnRemoval } from '../platform/keyboard';
import { usePresence } from '../platform/presence';
import { Avatar, colors, Icon, shared } from './ui';

type Props = {
  person: Conversation;
  receipts: boolean;
  query: string;
  retry: (id: string) => void;
  compact: boolean;
  /** Called with the IDs of messages actually on screen, whenever that set changes. */
  onPresented?: (ids: string[]) => void;
};

export function Messages({ person, receipts, query, retry, compact, onPresented }: Props) {
  const scroll = useRef<ScrollViewInstance>(null);
  const needle = query.trim().toLowerCase();
  const messages = needle
    ? person.messages.filter((m) => m.text.toLowerCase().includes(needle))
    : person.messages;
  const now = Date.now();
  const lastId = messages.at(-1)?.id;
  // On web, jump to the newest message before the first paint, so older messages above it are
  // never on screen for a frame and never counted as shown. `onContentSizeChange` follows later.
  useLayoutEffect(() => {
    if (Platform.OS !== 'web') return;
    const node = (
      scroll.current as { getScrollableNode?: () => unknown } | null
    )?.getScrollableNode?.();
    if (node instanceof HTMLElement) node.scrollTop = node.scrollHeight;
  }, [lastId]);
  usePresence(
    scroll,
    messages.map((m) => m.id),
    onPresented,
  );
  return (
    <ScrollView
      ref={scroll}
      role="log"
      tabIndex={0}
      accessibilityLabel="Conversation messages"
      style={shared.flex}
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={[styles.history, compact && styles.smallHistory]}
      onContentSizeChange={() => scroll.current?.scrollToEnd({ animated: false })}
    >
      {messages.length === 0 && (
        <Text style={shared.empty}>
          {needle
            ? 'No matching messages.'
            : 'No messages yet. Say hello to ' + person.name.split(' ')[0] + '.'}
        </Text>
      )}
      {messages.map((message, i) => {
        const mine = message.from === 'me';
        const unsent = message.delivery === 'failed';
        const speaker = mine ? 'You' : person.name;
        const previous = messages[i - 1],
          next = messages[i + 1];
        const day = dayLabel(message.time, now);
        const showDay = !previous || dayLabel(previous.time, now) !== day;
        const grouped =
          !showDay && previous?.from === message.from && message.time - previous.time < 180_000;
        const lastOfGroup =
          !next ||
          next.from !== message.from ||
          next.time - message.time >= 180_000 ||
          dayLabel(next.time, now) !== day;
        return (
          <View key={message.id} style={styles.message}>
            {showDay && (
              <View style={styles.day}>
                <Text style={styles.dayText}>{day}</Text>
              </View>
            )}
            <View style={[styles.line, mine && styles.outgoing, { marginTop: grouped ? 4 : 13 }]}>
              {!mine && !compact && (
                <View style={styles.face}>
                  {lastOfGroup && <Avatar size={30} index={person.portrait} />}
                </View>
              )}
              <View style={[styles.content, compact && styles.smallContent, mine && styles.right]}>
                <View
                  style={[
                    styles.bubble,
                    mine ? styles.sent : styles.received,
                    unsent && styles.unsent,
                  ]}
                  // Web only: lets the thread tell which messages are actually on screen.
                  {...({ dataSet: { messageId: message.id } } as object)}
                >
                  {Platform.OS === 'web' && <Text style={shared.visuallyHidden}>{speaker}</Text>}
                  <Text
                    accessibilityLabel={
                      Platform.OS === 'web' ? undefined : speaker + ', ' + message.text
                    }
                    selectable
                    style={[styles.text, mine && !unsent && styles.sentText]}
                  >
                    {message.text}
                  </Text>
                </View>
                {(lastOfGroup ||
                  message.delivery === 'failed' ||
                  message.delivery === 'dropped' ||
                  message.delivery === 'queued') && (
                  <MessageStatus message={message} receipts={receipts} retry={retry} log={scroll} />
                )}
              </View>
            </View>
          </View>
        );
      })}
    </ScrollView>
  );
}

function MessageStatus({
  message,
  receipts,
  retry,
  log,
}: {
  message: SampleMessage;
  receipts: boolean;
  retry: (id: string) => void;
  log: RefObject<ScrollViewInstance | null>;
}) {
  const retryButton = useFocusOnRemoval(log);
  const { delivery } = message;
  const read = delivery === 'read' && receipts;
  return (
    <View style={[shared.row, styles.status]}>
      <Text style={styles.stamp}>{clockTime(message.time)}</Text>
      {delivery === 'failed' ? (
        <Pressable
          ref={retryButton}
          accessibilityRole="button"
          accessibilityLabel="Failed · Retry message"
          onPress={() => retry(message.id)}
          style={[shared.row, styles.retry]}
          hitSlop={8}
        >
          <Icon name="alert-circle-outline" size={15} color={colors.fail} />
          <Text style={styles.error}>Failed · Retry</Text>
        </Pressable>
      ) : delivery === 'queued' ? (
        <Text style={styles.stamp}>· Queued</Text>
      ) : delivery === 'dropped' ? (
        <View accessible style={shared.row}>
          <Icon name="close-circle-outline" size={15} color={colors.muted} />
          <Text style={styles.stamp}> Not delivered</Text>
        </View>
      ) : delivery === 'sent' ? (
        <View accessible style={shared.row}>
          <Icon name="checkmark" size={16} color={colors.muted} />
          <Text style={styles.stamp}> Sent</Text>
        </View>
      ) : (
        delivery && (
          <View accessible style={shared.row}>
            <Icon name="checkmark-done" size={16} color={read ? colors.accent : colors.muted} />
            <Text style={[styles.stamp, read && styles.read]}> {read ? 'Read' : 'Delivered'}</Text>
          </View>
        )
      )}
      {message.note && (
        <Text accessibilityLiveRegion="polite" style={[styles.stamp, styles.note]}>
          {message.note}
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  history: {
    flexGrow: 1,
    paddingHorizontal: 34,
    paddingTop: 20,
    paddingBottom: 22,
    justifyContent: 'flex-end',
  },
  smallHistory: { paddingHorizontal: 16, paddingTop: 14, paddingBottom: 15 },
  message: { maxWidth: 1000, width: '100%', alignSelf: 'center' },
  line: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  outgoing: { justifyContent: 'flex-end' },
  face: { width: 30, marginTop: 7 },
  content: { alignItems: 'flex-start', maxWidth: '76%', flexShrink: 1 },
  smallContent: { maxWidth: '88%' },
  right: { alignItems: 'flex-end' },
  bubble: {
    paddingHorizontal: 16,
    paddingVertical: 11,
    borderRadius: 19,
    maxWidth: 540,
    flexShrink: 1,
  },
  received: {
    backgroundColor: colors.surface,
    borderBottomLeftRadius: 6,
    borderWidth: 1,
    borderColor: colors.line,
  },
  sent: { backgroundColor: colors.main, borderBottomRightRadius: 6 },
  unsent: { backgroundColor: colors.surface, borderWidth: 2, borderColor: colors.fail },
  text: { color: colors.ink, fontSize: 16, lineHeight: 23, flexShrink: 1 },
  sentText: { color: colors.onMain },
  status: { gap: 6, marginTop: 4, paddingHorizontal: 4, flexWrap: 'wrap' },
  stamp: { fontSize: 12, lineHeight: 17, color: colors.muted },
  read: { color: colors.accent },
  retry: { gap: 3, minHeight: 28 },
  error: { fontSize: 13, fontWeight: '600', color: colors.fail },
  note: { flexBasis: '100%', textAlign: 'right' },
  day: {
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 18,
    alignSelf: 'center',
    backgroundColor: colors.tint,
    marginVertical: 4,
  },
  dayText: { color: colors.muted, fontSize: 12, fontWeight: '600' },
});
