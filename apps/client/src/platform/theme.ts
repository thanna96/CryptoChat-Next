import { useSyncExternalStore } from 'react';
import { Platform } from 'react-native';
import { palette, type ColorName } from './palette';

const web = Platform.OS === 'web';
/** Holds `dark` or nothing. `public/theme.js` reads it before the first paint. */
const key = 'cryptochat.theme';

/** Variables on the web, so a theme change needs no render. Other platforms are light only. */
export const colors = Object.fromEntries(
  Object.entries(palette.light).map(([name, value]) => [
    name,
    web ? `var(--${name.replace(/[A-Z]/g, (letter) => '-' + letter.toLowerCase())})` : value,
  ]),
) as Record<ColorName, string>;

const listeners = new Set<() => void>();
const isDark = () => web && document.documentElement.dataset.theme === 'dark';

function apply(dark: boolean) {
  if (dark) document.documentElement.dataset.theme = 'dark';
  else delete document.documentElement.dataset.theme;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function setDark(dark: boolean) {
  try {
    if (dark) localStorage.setItem(key, 'dark');
    else localStorage.removeItem(key);
  } catch {
    // Storage is blocked. The choice then lasts until the page closes.
  }
  apply(dark);
}

/** The dark mode switch. `available` is false where there is only the light theme. */
export function useDarkMode() {
  const dark = useSyncExternalStore(subscribe, isDark, () => false);
  return { available: web, dark, toggle: () => setDark(!dark) };
}
