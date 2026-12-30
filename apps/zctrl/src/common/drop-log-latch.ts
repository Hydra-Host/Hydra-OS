const DEFAULT_WINDOW_MS = 60_000;
const DEFAULT_CAP = 1024;

export interface DropLogLatch {
  shouldLog(address: string, nowMs?: number): boolean;
}

// One log line per source per window; the cap bounds memory under a spoofed-source flood.
export function createDropLogLatch(windowMs: number = DEFAULT_WINDOW_MS, cap: number = DEFAULT_CAP): DropLogLatch {
  const until = new Map<string, number>();
  return {
    shouldLog(address, nowMs = Date.now()) {
      const expiry = until.get(address);
      if (expiry !== undefined && expiry > nowMs) return false;
      if (until.size >= cap) {
        for (const [key, exp] of until) if (exp <= nowMs) until.delete(key);
        if (until.size >= cap) return false;
      }
      until.set(address, nowMs + windowMs);
      return true;
    },
  };
}
