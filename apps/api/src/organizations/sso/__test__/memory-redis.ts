import { vi } from 'vitest';

/** An in-memory stand-in for the redis commands that the fixed-window budgets use; no time passes, so a TTL is the whole window. */
export function memoryRedis() {
  const counters = new Map<string, number>();
  const windows = new Map<string, number>();
  const redis = {
    get: vi.fn((key: string) => Promise.resolve(counters.has(key) ? String(counters.get(key)) : null)),
    ttl: vi.fn((key: string) => Promise.resolve(windows.get(key) ?? -2)),
    multi: vi.fn(() => {
      const steps: (() => [null, unknown])[] = [];
      const chain = {
        set: (key: string, value: number, _mode: string, seconds: number) => {
          steps.push(() => {
            if (!counters.has(key)) {
              counters.set(key, value);
              windows.set(key, seconds);
            }
            return [null, 'OK'];
          });
          return chain;
        },
        incr: (key: string) => {
          steps.push(() => {
            counters.set(key, (counters.get(key) ?? 0) + 1);
            return [null, counters.get(key)];
          });
          return chain;
        },
        exec: () => Promise.resolve(steps.map((step) => step())),
      };
      return chain;
    }),
  };
  return { redis, counters, windows };
}
