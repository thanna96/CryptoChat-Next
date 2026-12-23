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
  Switch,
  Text,
  View,
  type ViewInstance,
  type TextInputInstance,
} from 'react-native';
import { useFocusOnRemoval } from '../platform/keyboard';
import { TextField } from '../platform/TextField';
import { colors, useDarkMode } from '../platform/theme';

export { colors };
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

export function Avatar({
  index,
  size = 46,
  fill = colors.soft,
}: {
  index: number;
  size?: number;
  /** Behind the plain symbol, for a row that already has the soft color. */
  fill?: string;
}) {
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
          backgroundColor: fill,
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
        backgroundColor: colors.tint,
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
          backgroundColor: pressed || hovered ? (hover ?? colors.tint) : fill,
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
  hero = false,
  small = false,
  disabled,
  label,
}: {
  onPress: () => void;
  quiet?: boolean;
  /** On the hero color, where the main color would not stand out. */
  hero?: boolean;
  /** Less space at the sides, for a narrow row. */
  small?: boolean;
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
        small && { paddingHorizontal: 11 },
        quiet
          ? { borderColor: hero ? colors.heroInk : colors.field }
          : hero
            ? styles.heroMain
            : styles.main,
        (pressed || hovered) &&
          (quiet
            ? { backgroundColor: hero ? colors.scrim : colors.tint }
            : { backgroundColor: hero ? colors.heroPressed : colors.pressed }),
        disabled && { opacity: 0.55 },
      ]}
    >
      <Text
        style={[
          styles.buttonText,
          {
            color: quiet
              ? hero
                ? colors.heroInk
                : colors.accent
              : hero
                ? colors.onHeroMain
                : colors.onMain,
          },
        ]}
      >
        {children}
      </Text>
    </Pressable>
  );
}

/** An on and off control in the app's colors. */
export function Flip({
  label,
  value,
  onChange,
}: {
  label: string;
  value: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <Switch
      accessibilityLabel={label}
      value={value}
      onValueChange={onChange}
      thumbColor={colors.knob}
      trackColor={{ true: colors.main, false: colors.field }}
      // Web only: the thumb would otherwise turn a stock teal when on.
      {...({ activeThumbColor: colors.knob } as object)}
    />
  );
}

/** Turns dark mode on and off, as one icon. */
export function ThemeTool({ color, hover }: { color?: string; hover?: string }) {
  const { available, dark, toggle } = useDarkMode();
  if (!available) return null;
  return (
    <Tool
      label={dark ? 'Use light mode' : 'Use dark mode'}
      icon={dark ? 'sunny-outline' : 'moon-outline'}
      onPress={toggle}
      color={color}
      hover={hover}
    />
  );
}

/** The same choice as a labelled setting. */
export function ThemeSetting() {
  const { available, dark, toggle } = useDarkMode();
  if (!available) return null;
  return (
    <View style={[shared.row, styles.setting]}>
      <View style={shared.flex}>
        <Text style={styles.settingName}>Dark mode</Text>
        <Text style={shared.sub}>Remembered in this browser.</Text>
      </View>
      <Flip label="Dark mode" value={dark} onChange={toggle} />
    </View>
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
        placeholderTextColor={colors.muted}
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
  tool: { height: 42, width: 42, alignItems: 'center', justifyContent: 'center', borderRadius: 13 },
  button: {
    paddingHorizontal: 18,
    paddingVertical: 13,
    borderRadius: 14,
    borderWidth: 1.5,
    borderColor: 'transparent',
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 48,
  },
  main: { backgroundColor: colors.main },
  heroMain: { backgroundColor: colors.heroMain },
  buttonText: { fontSize: 16, fontWeight: '700' },
  setting: { gap: 14, paddingVertical: 7 },
  settingName: { fontSize: 16, fontWeight: '600', color: colors.ink, marginBottom: 3 },
  search: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 13,
    backgroundColor: colors.tint,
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
