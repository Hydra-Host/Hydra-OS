// Device health and the live agent signals must probe a host the same way, so a reachability answer means the same
// thing in both: one shared adapter owns the probe shape, and callers only choose the address, count and timeout.
import { describe, expect, it, vi } from 'vitest';

import { singlePingAdapter } from '../ping-once';

describe('singlePingAdapter', () => {
  it('sends the shared probe shape and only the caller address, count and timeout', async () => {
    const executePingTest = vi.fn(async () => ({ result: 'success', target_ip: '10.9.0.7', metrics: {} }));
    const create = vi.fn(() => ({ executePingTest, executeBatchPingTest: vi.fn() }));
    const extra = { ip: '10.9.0.7', count: 1, timeout: 3, packetSize: 9000 };

    await singlePingAdapter({ create } as never).create('job-1').executePingTest(extra);

    expect(create).toHaveBeenCalledWith('job-1');
    expect(executePingTest).toHaveBeenCalledExactlyOnceWith({
      ip: '10.9.0.7',
      count: 1,
      timeout: 3,
      packetSize: 56,
      interval: 1,
      extendedMetrics: false,
    });
  });
});
