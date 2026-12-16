import { Platform } from 'react-native';

// Keep this in step with the short-screen rules in web.css.
const shortScreen = '(max-height: 439px)';

/** Keep the focused control in its panel after a resize or a search/emoji transition. */
export function syncPanelFocus() {
  if (Platform.OS !== 'web' || !window.matchMedia(shortScreen).matches) return;
  const frame = requestAnimationFrame(() => {
    const active = document.activeElement;
    const panel = active?.closest('#chat-rail, #chat-list, #chat-thread');
    if (!(active instanceof HTMLElement) || !(panel instanceof HTMLElement)) return;
    const searchBar = active.closest('#chat-thread-search');
    if (searchBar instanceof HTMLElement) {
      // Put results immediately below the search field.
      panel.scrollTop = searchBar.offsetTop;
      return;
    }
    const box = active.getBoundingClientRect();
    const clip = panel.getBoundingClientRect();
    if (box.top < clip.top) panel.scrollTop += box.top - clip.top;
    else if (box.bottom > clip.bottom) panel.scrollTop += box.bottom - clip.bottom;
  });
  return () => cancelAnimationFrame(frame);
}
