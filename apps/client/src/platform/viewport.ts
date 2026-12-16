import { Platform, type ViewInstance } from 'react-native';

// Keep this in step with the short-screen rules in web.css.
const shortScreen = '(max-height: 439px)';

/**
 * On a short browser window the conversation scrolls as one panel. Move a newly opened bar to
 * the top of that panel so the messages below it stay in view. Only the panel scrolls, so the
 * demo notice above it stays put. Native layouts are unchanged.
 */
export function revealOnShortScreen(target: ViewInstance | null) {
  if (Platform.OS !== 'web' || !(target instanceof HTMLElement)) return;
  const panel = target.parentElement;
  if (panel && panel === target.offsetParent && window.matchMedia(shortScreen).matches) {
    panel.scrollTop = target.offsetTop;
  }
}
