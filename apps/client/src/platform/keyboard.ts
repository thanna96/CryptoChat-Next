import { useEffect } from 'react';
import {
  AccessibilityInfo,
  findNodeHandle,
  Platform,
  type TextInputInstance,
  type ViewInstance,
} from 'react-native';

// WebKit may clear isComposing before the Enter that accepts a text candidate.
export function isComposing(event: { isComposing?: boolean; keyCode?: number }) {
  return event.isComposing || event.keyCode === 229;
}

export function useShortcuts(onSearch: () => void, onDismiss: () => void, enabled: boolean) {
  useEffect(() => {
    if (Platform.OS !== 'web' || !enabled) return;
    function onKey(event: KeyboardEvent) {
      if (isComposing(event)) return;
      if (event.key === 'Escape') onDismiss();
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        onSearch();
      }
    }
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [onSearch, onDismiss, enabled]);
}

/** A remounted web textarea starts at column zero even when a draft is present. */
export function focusDraft(target: TextInputInstance | null) {
  if (Platform.OS !== 'web' || !target) return;
  target.focus();
  if (target instanceof HTMLTextAreaElement) {
    target.setSelectionRange(target.value.length, target.value.length);
  }
}

export function restoreFocus(target: ViewInstance | null) {
  if (!target) return;
  if (Platform.OS === 'web') {
    target.focus();
  } else {
    const handle = findNodeHandle(target);
    if (handle != null) AccessibilityInfo.setAccessibilityFocus(handle);
  }
}
