import portraits from '../../assets/portraits.jpg';
import Ionicons from '@expo/vector-icons/Ionicons';
import {
  useRef,
  type ComponentProps,
  type PropsWithChildren,
  type Ref,
  type RefObject,
} from 'react';
import {
  Image,
  Pressable,
  StyleSheet,
  Text,
  View,
  type ViewInstance,
  type TextInputInstance,
} from 'react-native';
import { useFocusOnRemoval } from '../platform/keyboard';
import { TextField } from '../platform/TextField';

export const colors = {
  ink: '#152C2B',
  muted: '#536B69',
  subtle: '#607675',
  border: '#E0E8E6',
  accent: '#087661',
  pressed: '#065E50',
  mint: '#DCF4EC',
  pale: '#F0F5F4',
  white: '#FFFFFF',
  canvas: '#F5F8F7',
  rail: '#112F2D',
  warning: '#A43B25',
};
export type Glyph = ComponentProps<typeof Ionicons>['name'];

export function Icon({
  name,
  size = 22,
  color = colors.muted,
}: {
  name: Glyph;
  size?: number;
  color?: string;
}) {
  return <Ionicons name={name} size={size} color={color} accessible={false} aria-hidden />;
}

export function Avatar({ index, size = 46 }: { index: number; size?: number }) {
  // The live build shows no portraits for real accounts: a negative index is a plain symbol.
  if (index < 0)
    return (
      <View
        aria-hidden
        style={{
          width: size,
          height: size,
          borderRadius: size / 2,
          alignItems: 'center',
          justifyContent: 'center',
          backgroundColor: colors.mint,
        }}
      >
        <Icon name="person" size={Math.round(size * 0.5)} color={colors.accent} />
      </View>
    );
  // One local contact sheet, with no external avatar requests or user identifiers.
  return (
    <View
      aria-hidden
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        overflow: 'hidden',
        backgroundColor: colors.pale,
      }}
    >
      <Image
        source={portraits}
        accessible={false}
        resizeMode="cover"
        style={{
          width: 3 * size,
          height: 3 * size,
          left: -(index % 3) * size,
          top: -Math.floor(index / 3) * size,
        }}
      />
    </View>
  );
}

type ToolProps = {
  label: string;
  icon: Glyph;
  onPress: () => void;
  size?: number;
  color?: string;
  fill?: string;
  hover?: string;
  disabled?: boolean;
  buttonRef?: Ref<ViewInstance>;
};
export function Tool({
  label,
  icon,
  onPress,
  size = 22,
  color = colors.muted,
  fill,
  hover,
  disabled,
  buttonRef,
}: ToolProps) {
  return (
    <Pressable
      ref={buttonRef}
      accessibilityLabel={label}
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      hitSlop={2}
      style={({ pressed, hovered }) => [
        styles.tool,
        {
          backgroundColor: pressed || hovered ? (hover ?? colors.pale) : fill,
          opacity: pressed ? 0.75 : 1,
        },
      ]}
    >
      <Icon name={icon} color={color} size={size} />
    </Pressable>
  );
}

export function Button({
  children,
  onPress,
  quiet = false,
  disabled,
  label,
}: {
  onPress: () => void;
  quiet?: boolean;
  disabled?: boolean;
  /** An accessible name when the visible text alone is not enough. */
  label?: string;
} & PropsWithChildren) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={disabled === undefined ? undefined : { disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed, hovered }) => [
        styles.button,
        disabled && { opacity: 0.55 },
        {
          backgroundColor: quiet
            ? colors.pale
            : pressed || hovered
              ? colors.pressed
              : colors.accent,
        },
      ]}
    >
      <Text style={[styles.buttonText, quiet && { color: colors.accent }]}>{children}</Text>
    </Pressable>
  );
}

export function Search({
  value,
  onChange,
  placeholder,
  inputRef,
  returnFocusRef,
  onClose,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  inputRef?: RefObject<TextInputInstance | null>;
  returnFocusRef?: RefObject<ViewInstance | null>;
  onClose?: () => void;
}) {
  const localInput = useRef<TextInputInstance>(null);
  const input = inputRef ?? localInput;
  const dismissButton = useFocusOnRemoval(returnFocusRef ?? input);
  return (
    <View style={styles.search}>
      <Icon name="search-outline" size={19} />
      <TextField
        ref={input}
        accessibilityLabel={placeholder}
        placeholder={placeholder}
        value={value}
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="search"
        placeholderTextColor={colors.subtle}
        onChangeText={onChange}
        style={styles.searchText}
      />
      {(!!value || onClose) && (
        <Tool
          label={onClose ? 'Close search' : 'Clear search'}
          icon="close-outline"
          buttonRef={dismissButton}
          onPress={() => {
            onChange('');
            onClose?.();
          }}
          size={20}
        />
      )}
    </View>
  );
}

export const shared = StyleSheet.create({
  visuallyHidden: {
    position: 'absolute',
    width: 1,
    height: 1,
    overflow: 'hidden',
    userSelect: 'none',
  },
  row: { flexDirection: 'row', alignItems: 'center' },
  flex: { flex: 1, minWidth: 0, minHeight: 0 },
  title: { fontSize: 18, fontWeight: '700', letterSpacing: -0.45, color: colors.ink },
  sub: { color: colors.muted, fontSize: 14, lineHeight: 20 },
  empty: { textAlign: 'center', padding: 26, fontSize: 15, color: colors.muted, lineHeight: 22 },
});
const styles = StyleSheet.create({
  tool: { height: 42, width: 42, alignItems: 'center', justifyContent: 'center', borderRadius: 21 },
  button: {
    paddingHorizontal: 18,
    paddingVertical: 13,
    borderRadius: 13,
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 48,
  },
  buttonText: { fontSize: 16, fontWeight: '600', color: colors.white },
  search: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 13,
    backgroundColor: colors.pale,
    paddingLeft: 14,
    gap: 9,
    minHeight: 44,
  },
  searchText: {
    color: colors.ink,
    flex: 1,
    fontSize: 15,
    minHeight: 44,
    minWidth: 0,
    paddingVertical: 6,
    paddingHorizontal: 2,
  },
});
