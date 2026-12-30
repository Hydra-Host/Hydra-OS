import { describe, expect, it } from 'vitest';

import { createDropLogLatch } from '../drop-log-latch.js';

describe('createDropLogLatch', () => {
  it('admits one line per address per window and again after it', () => {
    const latch = createDropLogLatch(1000);

    expect(latch.shouldLog('203.0.113.7', 0)).toBe(true);
    expect(latch.shouldLog('203.0.113.7', 999)).toBe(false);
    expect(latch.shouldLog('203.0.113.8', 999)).toBe(true);
    expect(latch.shouldLog('203.0.113.7', 1000)).toBe(true);
  });

  it('stays bounded at the cap until entries expire', () => {
    const latch = createDropLogLatch(1000, 2);

    expect(latch.shouldLog('192.0.2.1', 0)).toBe(true);
    expect(latch.shouldLog('192.0.2.2', 0)).toBe(true);
    expect(latch.shouldLog('192.0.2.3', 500)).toBe(false);
    expect(latch.shouldLog('192.0.2.3', 1000)).toBe(true);
  });
});
