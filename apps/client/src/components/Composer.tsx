import type { RefObject } from 'react';
import { Platform, Pressable, StyleSheet, Text, type TextInputInstance, View } from 'react-native';
import { textLimit } from '../features/demo';
import { isComposing } from '../platform/keyboard';
import { TextField } from '../platform/TextField';
import { colors, Icon, shared, Tool } from './ui';

type Props = {
  draft: string;
  change: (text: string) => void;
  send: () => void;
  input: RefObject<TextInputInstance | null>;
  compact: boolean;
  showEmoji: boolean;
  setEmoji: (visible: boolean) => void;
};

export function Composer({ draft, change, send, input, compact, showEmoji, setEmoji }: Props) {
  const ready = draft.trim().length > 0;
  const submit = () => {
    if (!ready) return;
    send();
    input.current?.focus();
  };
  return (
    <View style={[styles.panel, compact && styles.compact]}>
      {showEmoji && (
        <View style={[shared.row, styles.emoji]}>
          {['👍', '❤️', '😊', '😂', '🙌', '✨', '☕', '📷'].map((symbol) => (
            <Pressable
              key={symbol}
              accessibilityRole="button"
              accessibilityLabel={'Insert ' + symbol}
              onPress={() => {
                if (draft.length + symbol.length <= textLimit) change(draft + symbol);
                setEmoji(false);
                input.current?.focus();
              }}
              style={({ pressed, hovered }) => [
                styles.option,
                (pressed || hovered) && { backgroundColor: colors.mint },
              ]}
            >
              <Text style={styles.symbol}>{symbol}</Text>
            </Pressable>
          ))}
        </View>
      )}
      <View style={styles.box}>
        <Tool
          label={showEmoji ? 'Close emoji picker' : 'Add emoji'}
          icon={showEmoji ? 'close-outline' : 'happy-outline'}
          onPress={() => setEmoji(!showEmoji)}
          size={25}
          color={colors.accent}
        />
        <TextField
          ref={input}
          accessibilityLabel="Message"
          multiline
          numberOfLines={1}
          maxLength={textLimit}
          autoCorrect={false}
          spellCheck={false}
          autoComplete="off"
          placeholder="Type a message…"
          value={draft}
          placeholderTextColor={colors.subtle}
          style={styles.input}
          onChangeText={change}
          onKeyPress={(event) => {
            if (Platform.OS !== 'web') return;
            const key = event.nativeEvent as typeof event.nativeEvent & {
              shiftKey?: boolean;
              isComposing?: boolean;
              keyCode?: number;
            };
            if (key.key === 'Enter' && !key.shiftKey && !isComposing(key)) {
              event.preventDefault();
              submit();
            }
          }}
        />
        <Pressable
          accessibilityLabel="Send message"
          accessibilityRole="button"
          disabled={!ready}
          onPress={submit}
          style={({ pressed, hovered }) => [
            styles.send,
            { backgroundColor: ready && (pressed || hovered) ? colors.pressed : colors.accent },
          ]}
        >
          <Icon name="arrow-up" color={colors.white} size={24} />
        </Pressable>
      </View>
      {draft.length >= textLimit - 100 && (
        <Text style={styles.remaining} accessibilityLiveRegion="polite">
          {textLimit - draft.length} characters remaining
        </Text>
      )}
    </View>
  );
}
const styles = StyleSheet.create({
  panel: {
    paddingHorizontal: 28,
    paddingBottom: 24,
    paddingTop: 5,
    width: '100%',
    maxWidth: 1060,
    alignSelf: 'center',
  },
  compact: { paddingHorizontal: 12, paddingBottom: 12 },
  box: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.white,
    paddingHorizontal: 9,
    paddingVertical: 8,
    borderRadius: 27,
    borderWidth: 1,
    borderColor: '#D6E2DE',
    gap: 6,
    boxShadow: '0 2px 6px rgba(25,50,45,.035)',
  },
  input: {
    flex: 1,
    minWidth: 0,
    minHeight: 42,
    maxHeight: 105,
    paddingVertical: 10,
    paddingHorizontal: 2,
    fontSize: 16,
    lineHeight: 22,
    color: colors.ink,
  },
  send: { width: 42, height: 42, borderRadius: 22, alignItems: 'center', justifyContent: 'center' },
  emoji: {
    flexWrap: 'wrap',
    alignSelf: 'flex-start',
    backgroundColor: colors.white,
    borderRadius: 20,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 6,
    marginBottom: 5,
  },
  option: {
    height: 42,
    width: 42,
    justifyContent: 'center',
    alignItems: 'center',
    borderRadius: 14,
  },
  symbol: { fontSize: 23 },
  remaining: {
    fontSize: 12,
    color: colors.muted,
    alignSelf: 'flex-end',
    marginRight: 10,
    marginTop: 5,
  },
});
