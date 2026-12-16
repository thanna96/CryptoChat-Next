import { useEffect, useState } from 'react';

export type TabRole = 'checking' | 'active' | 'other-tab' | 'unsupported';

const lockName = 'cryptochat-live-active-tab';

/**
 * Only one tab per browser profile may drive the crypto store. The first tab holds a Web Lock
 * until it closes. Other tabs wait in the queue and take over when it is released.
 */
export function useActiveTab(): TabRole {
  const [role, setRole] = useState<TabRole>('checking');
  useEffect(() => {
    const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
    if (!locks) {
      setRole('unsupported');
      return;
    }
    const controller = new AbortController();
    let release: (() => void) | null = null;
    const hold = () =>
      new Promise<void>((resolve) => {
        release = resolve;
        setRole('active');
      });
    void locks
      .request(lockName, { ifAvailable: true }, (lock) => (lock ? hold() : null))
      .then(() => {
        if (release || controller.signal.aborted) return;
        setRole('other-tab');
        return locks.request(lockName, { signal: controller.signal }, hold);
      })
      .catch(() => {
        // Aborted while waiting for the other tab.
      });
    return () => {
      controller.abort();
      (release as (() => void) | null)?.();
    };
  }, []);
  return role;
}
