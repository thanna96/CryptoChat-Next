import { useEffect, useRef, type RefObject } from 'react';

/**
 * Which message bubbles are actually on screen in the visible part of a scrolling thread.
 *
 * The rule: a message counts as shown once at least half of its bubble lies inside the visible
 * part of the thread, or, for a bubble taller than the thread itself, once it fills at least
 * half of the visible part. There is no minimum time: a message that scrolls past counts if the
 * browser rendered it like that in any frame. Messages above or below the fold never count.
 * Whether the tab is visible and focused and whether a dialog covers the thread is decided by
 * the caller, not here.
 */
export function shownEnough(visibleHeight: number, height: number, viewportHeight: number) {
  if (height <= 0 || viewportHeight <= 0 || visibleHeight <= 0) return false;
  return visibleHeight >= Math.min(height, viewportHeight) / 2;
}

/** The attribute that carries a message ID on its bubble. */
export const presenceAttribute = 'data-message-id';

type Scrollable = { getScrollableNode?: () => unknown } | null;

/**
 * Reports the IDs of messages shown under `shownEnough` whenever that set changes. Web only;
 * elsewhere it reports nothing, so nothing counts as read without a measurement.
 */
export function usePresence(
  scroll: RefObject<Scrollable>,
  ids: readonly string[],
  onPresented: ((ids: string[]) => void) | undefined,
) {
  const report = useRef(onPresented);
  report.current = onPresented;
  const key = ids.join(',');
  useEffect(() => {
    if (!report.current) return;
    if (typeof IntersectionObserver === 'undefined' || typeof document === 'undefined') return;
    const root = scroll.current?.getScrollableNode?.();
    if (!(root instanceof HTMLElement)) return;
    const shown = new Set<string>();
    let last = '';
    const publish = () => {
      const now = [...shown].sort().join(',');
      if (now === last) return;
      last = now;
      report.current?.([...shown]);
    };
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const id = (entry.target as HTMLElement).getAttribute(presenceAttribute);
          if (!id) continue;
          const visible = entry.isIntersecting ? entry.intersectionRect.height : 0;
          const viewport = entry.rootBounds?.height ?? root.clientHeight;
          if (shownEnough(visible, entry.boundingClientRect.height, viewport)) shown.add(id);
          else shown.delete(id);
        }
        publish();
      },
      { root, threshold: Array.from({ length: 21 }, (_, i) => i / 20) },
    );
    for (const node of root.querySelectorAll(`[${presenceAttribute}]`)) observer.observe(node);
    return () => {
      observer.disconnect();
      report.current?.([]);
    };
  }, [scroll, key]);
}
