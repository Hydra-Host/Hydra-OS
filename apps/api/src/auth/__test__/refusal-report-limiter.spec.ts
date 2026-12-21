// Proves: refusal reports are capped per key and in total inside a window, and the dropped count is carried forward.
import { RefusalReportLimiter } from 'src/auth/refusal-report-limiter';
import { describe, expect, it } from 'vitest';

const limiterAt = (clock: { now: number }) =>
  new RefusalReportLimiter({ windowMs: 1_000, perKey: 2, total: 3 }, () => clock.now);

describe('RefusalReportLimiter', () => {
  it('admits a key up to its cap and then drops it', () => {
    const limiter = limiterAt({ now: 0 });

    expect([limiter.admit('a'), limiter.admit('a'), limiter.admit('a'), limiter.admit('a')]).toEqual([0, 0, null, null]);
  });

  it('reports how many were dropped with the next admitted report', () => {
    const limiter = limiterAt({ now: 0 });
    limiter.admit('a');
    limiter.admit('a');
    limiter.admit('a');
    limiter.admit('a');

    expect(limiter.admit('b')).toBe(2);
    expect(limiter.admit('b')).toBeNull();
  });

  it('caps the total across keys, so rotating the key cannot flood', () => {
    const limiter = limiterAt({ now: 0 });

    const admitted = Array.from({ length: 50 }, (_unused, index) => limiter.admit(`key-${index}`));

    expect(admitted.filter((result) => result !== null)).toHaveLength(3);
  });

  it('starts again in the next window', () => {
    const clock = { now: 0 };
    const limiter = limiterAt(clock);
    limiter.admit('a');
    limiter.admit('a');
    limiter.admit('a');

    clock.now = 1_000;

    expect(limiter.admit('a')).toBe(1);
  });
});
