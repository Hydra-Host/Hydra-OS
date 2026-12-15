import { useCallback, useRef } from 'react';

// The ref is set synchronously, so a second click lands before `isPending` re-renders the button disabled.
// One slot per hook instance: every call through it competes, so give independent actions their own instance.
export function useSingleFlight() {
  const inFlight = useRef(false);
  return useCallback(async (fn: () => Promise<unknown>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      await fn();
    } finally {
      inFlight.current = false;
    }
  }, []);
}
