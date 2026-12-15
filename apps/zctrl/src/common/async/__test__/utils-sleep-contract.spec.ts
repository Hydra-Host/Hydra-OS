// Pins the @repo/utils sleep contract the bridge's former local copies relied on (no signal: plain timer, never rejects).
import { afterEach, describe, expect, it, vi } from 'vitest';

import { sleep } from '@repo/utils';

import { sleep as redfishSleep } from '../../../redfish/vendor/base/base';

describe('@repo/utils sleep without a signal', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves to undefined exactly when the delay elapses', async () => {
    vi.useFakeTimers();
    let settled = false;
    const pending = sleep(1500).then((value) => {
      settled = true;
      return value;
    });

    await vi.advanceTimersByTimeAsync(1499);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    await expect(pending).resolves.toBeUndefined();
  });

  it('arms exactly one timer and leaves none behind', async () => {
    vi.useFakeTimers();
    const pending = sleep(10);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(10);
    await pending;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('treats a zero delay as a timer tick, not a synchronous return', async () => {
    vi.useFakeTimers();
    let settled = false;
    void sleep(0).then(() => {
      settled = true;
    });

    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(true);
  });

  it('is the function the redfish vendor base re-exports', () => {
    expect(redfishSleep).toBe(sleep);
  });
});
