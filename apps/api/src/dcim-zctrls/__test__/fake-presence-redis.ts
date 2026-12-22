import { vi } from 'vitest';

export function fakePresenceRedis(hashes: Record<string, Record<string, string>> | Error) {
  return {
    scan: vi.fn(async () => {
      if (hashes instanceof Error) throw hashes;
      return ['0', Object.keys(hashes)] as [string, string[]];
    }),
    hgetall: vi.fn(async (key: string) => (hashes instanceof Error ? {} : (hashes[key] ?? {}))),
  };
}

export const fresh = () => String(Date.now() / 1000);
