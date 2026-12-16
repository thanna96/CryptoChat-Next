import { useCallback, useEffect, useRef, type RefObject } from 'react';
import { AccessibilityInfo, findNodeHandle, Platform, type ViewInstance } from 'react-native';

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

/** Wait for the field to mount without taking focus back from a later action. */
export function focusNewSearch(input: RefObject<ViewInstance | null>) {
  const trigger = Platform.OS === 'web' ? document.activeElement : null;
  requestAnimationFrame(() => {
    if (Platform.OS !== 'web' || document.activeElement === trigger) input.current?.focus();
  });
}

/** Return focus only when the control being removed still owns it. */
export function useFocusOnRemoval(destination: RefObject<ViewInstance | null>) {
  const control = useRef<ViewInstance>(null);
  return useCallback(
    (node: ViewInstance | null) => {
      if (Platform.OS !== 'web') return;
      const previous = control.current;
      control.current = node;
      if (!node && previous instanceof HTMLElement && document.activeElement === previous) {
        destination.current?.focus();
      }
    },
    [destination],
  );
}

export function focusThread(target: ViewInstance | null, preserveFocus = false) {
  if (Platform.OS !== 'web' || !target) return;
  // A resize can remove the focused control or leave a draft mid-edit.
  if (preserveFocus && document.activeElement !== document.body) return;
  target.focus();
  // A remounted web textarea starts at column zero even when a draft is present.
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
