import { useEffect } from 'react';
import type { LiveEngine } from './engine.ts';

/** Without a key press, click or touch for this long, the passphrase is needed again. */
export const idleLockMs = 15 * 60_000;

/** Whether an app last used at `last` must lock. A clock set back locks too. */
export const idleTooLong = (last: number, now: number) => now < last || now - last >= idleLockMs;

/** Locks the engine once nobody has used the page for a while, asleep or not. */
export function useIdleLock(engine: LiveEngine, active: boolean) {
  useEffect(() => {
    if (!active || typeof document === 'undefined') return;
    let last = Date.now();
    const check = () => {
      if (!idleTooLong(last, Date.now())) return true;
      void engine.lock();
      return false;
    };
    // Timers stop while a computer sleeps. The first event after it wakes locks instead of counting
    // as use.
    const used = () => {
      if (check()) last = Date.now();
    };
    const events = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const;
    for (const event of events)
      document.addEventListener(event, used, { capture: true, passive: true });
    document.addEventListener('visibilitychange', check);
    const timer = setInterval(check, 15_000);
    return () => {
      for (const event of events) document.removeEventListener(event, used, { capture: true });
      document.removeEventListener('visibilitychange', check);
      clearInterval(timer);
    };
  }, [engine, active]);
}
