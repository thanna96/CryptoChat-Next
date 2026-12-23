import type { Conversation } from '@cryptochat/contracts';
import type { RefObject } from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  type TextInputInstance,
  View,
  type ViewInstance,
} from 'react-native';
import { filteredThreads, type Demo, type Filter } from '../features/demo';
import { clockTime, dayLabel, preview } from '../features/presentation';
import { Avatar, colors, Icon, Search, shared, Tool } from './ui';

type Props = {
  demo: Demo;
  activeId?: string;
  compact: boolean;
  query: string;
  filter: Filter;
  searchRef: RefObject<TextInputInstance | null>;
  rowRef: (id: string, element: ViewInstance | null) => void;
  open: (thread: Conversation) => void;
  onSearch: (text: string) => void;
  onFilter: (value: Filter) => void;
  onNewChat: () => void;
  onSettings: () => void;
  /** Shown instead of the favorites hint when there are no chats at all. */
  emptyText?: string;
};

export function Inbox({
  demo,
  activeId,
  compact,
  query,
  filter,
  searchRef,
  rowRef,
  open,
  onSearch,
  onFilter,
  onNewChat,
  onSettings,
  emptyText,
}: Props) {
  const threads = filteredThreads(demo.conversations, filter, query);
  const unread = demo.conversations.filter((thread) => thread.unread > 0).length;
  const now = Date.now();
  return (
    <View id="chat-list" style={[shared.flex, styles.panel]}>
      <View style={styles.controls}>
        <View style={shared.row}>
          <Text role="heading" aria-level={1} style={[shared.flex, styles.heading]}>
            Chats
          </Text>
          {compact && <Tool label="Open settings" icon="settings-outline" onPress={onSettings} />}
          <Tool
            label="New chat"
            icon="create-outline"
            onPress={onNewChat}
            size={23}
            color={colors.accent}
            fill={colors.soft}
            hover={colors.tint}
          />
        </View>
        <Search inputRef={searchRef} value={query} onChange={onSearch} placeholder="Search chats" />
        <View style={[shared.row, styles.filters]}>
          {(['All', 'Unread', 'Favorites'] as const).map((choice) => {
            const selected = filter === choice;
            return (
              <Pressable
                key={choice}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                aria-pressed={selected}
                onPress={() => onFilter(choice)}
                style={({ hovered, pressed }) => [
                  styles.chip,
                  (hovered || pressed) && styles.hoverChip,
                  selected && styles.selectedChip,
                ]}
              >
                <Text style={[styles.chipText, selected && styles.selectedText]}>
                  {choice}
                  {choice === 'Unread' && unread ? '  ' + unread : ''}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>
      <ScrollView
        id="chat-list-rows"
        style={shared.flex}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.rows}
      >
        {threads.map((thread) => {
          const last = thread.messages.at(-1);
          const active = thread.id === activeId;
          const unread = thread.unread > 0;
          const line = preview(thread, demo.drafts[thread.id]);
          const day = last && dayLabel(last.time, now);
          const time = last && day === 'Today' ? clockTime(last.time) : day;
          const failed = last?.delivery === 'failed' && !demo.drafts[thread.id];
          return (
            <Pressable
              key={thread.id}
              ref={(element) => rowRef(thread.id, element)}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              aria-current={active || undefined}
              onPress={() => open(thread)}
              style={({ hovered, pressed }) => [
                styles.item,
                (hovered || pressed) && styles.hoverItem,
                active && styles.activeItem,
              ]}
            >
              <Avatar
                index={thread.portrait}
                size={48}
                fill={active ? colors.surface : undefined}
              />
              <View style={[shared.flex, styles.details]}>
                <View style={[shared.row, styles.between]}>
                  <Text numberOfLines={2} style={[styles.name, unread && styles.bold]}>
                    {thread.name}
                  </Text>
                  {last && <Text style={[styles.time, unread && styles.unreadTime]}>{time}</Text>}
                </View>
                <View style={[shared.row, styles.between]}>
                  {failed && <Icon name="alert-circle" color={colors.fail} size={16} />}
                  {!thread.checked && (
                    <Icon name="shield-outline" size={15} color={colors.accent} />
                  )}
                  <Text numberOfLines={1} style={[styles.preview, unread && styles.unreadLine]}>
                    {line}
                  </Text>
                  {unread && (
                    <View style={styles.badge}>
                      <Text style={styles.counter}>{thread.unread}</Text>
                      <Text style={shared.visuallyHidden}>unread</Text>
                    </View>
                  )}
                  {failed && <Text style={shared.visuallyHidden}>Failed to send</Text>}
                </View>
              </View>
            </Pressable>
          );
        })}
        {threads.length === 0 && (
          <Text accessibilityLiveRegion="polite" style={shared.empty}>
            {query
              ? 'No chats found. Try another name or message.'
              : filter === 'Unread'
                ? 'You’re all caught up.'
                : filter === 'All' && emptyText
                  ? emptyText
                  : 'No favorites yet. Open a chat’s details to add one.'}
          </Text>
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { backgroundColor: colors.surface },
  controls: { paddingHorizontal: 20, paddingTop: 19, paddingBottom: 13, gap: 16 },
  heading: { fontSize: 29, fontWeight: '800', letterSpacing: -0.9, color: colors.ink },
  filters: { gap: 7, flexWrap: 'wrap' },
  chip: {
    minHeight: 34,
    justifyContent: 'center',
    paddingHorizontal: 15,
    paddingVertical: 7,
    borderRadius: 20,
    backgroundColor: colors.tint,
  },
  hoverChip: { backgroundColor: colors.line },
  selectedChip: { backgroundColor: colors.main },
  chipText: { fontSize: 14, fontWeight: '500', color: colors.muted },
  selectedText: { color: colors.onMain, fontWeight: '600' },
  rows: { paddingHorizontal: 10, paddingBottom: 20, gap: 3 },
  item: {
    minHeight: 78,
    paddingVertical: 13,
    paddingHorizontal: 12,
    borderRadius: 15,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 13,
  },
  hoverItem: { backgroundColor: colors.canvas },
  activeItem: { backgroundColor: colors.soft },
  details: { gap: 5 },
  between: { justifyContent: 'space-between', gap: 6 },
  name: { flexShrink: 1, fontSize: 16, fontWeight: '600', letterSpacing: -0.2, color: colors.ink },
  bold: { fontWeight: '700' },
  time: { color: colors.muted, fontSize: 12 },
  unreadTime: { color: colors.accent, fontWeight: '600' },
  preview: { fontSize: 14, lineHeight: 20, flex: 1, color: colors.muted },
  unreadLine: { fontWeight: '500', color: colors.ink },
  badge: {
    minWidth: 20,
    minHeight: 20,
    paddingHorizontal: 5,
    borderRadius: 11,
    backgroundColor: colors.main,
    alignItems: 'center',
    justifyContent: 'center',
  },
  counter: { color: colors.onMain, fontSize: 12, fontWeight: '700' },
});
