// Proves a zone controller in maintenance takes no queue work, lets a running worker finish, and resumes after.
import type { Queue } from 'bullmq';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BullmqSupervisorService, type SupervisedWorker } from '../bullmq-supervisor.service.js';

function idleWorker() {
  let end: () => void = () => {};
  const ended = new Promise<void>((resolve) => {
    end = resolve;
  });
  const close = vi.fn(async (_force?: boolean) => end());
  const worker: SupervisedWorker = { run: () => ended, close };
  return { worker, close };
}

const sweepQueue = {
  name: 'q',
  client: Promise.resolve({ zrangebyscore: async () => [], zscore: async () => null }),
  toKey: (type: string) => `q:${type}`,
  getJob: async () => undefined,
  close: async () => {},
} as unknown as Queue;

describe('BullmqSupervisorService in maintenance', () => {
  let supervisor: BullmqSupervisorService;

  beforeEach(() => {
    vi.useFakeTimers();
    supervisor = new BullmqSupervisorService();
  });

  afterEach(async () => {
    supervisor.requestShutdown();
    await vi.runAllTimersAsync();
    vi.useRealTimers();
  });

  it('starts no worker while paused and starts one once the pause lifts', async () => {
    let paused = true;
    const factory = vi.fn(() => idleWorker().worker);

    supervisor.start(factory, factory, sweepQueue, sweepQueue, 3600, undefined, () => paused);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(factory).not.toHaveBeenCalled();

    paused = false;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(factory).toHaveBeenCalledTimes(2);
  });

  it('closes a running worker gracefully when the pause begins and does not replace it', async () => {
    let paused = false;
    const workers: ReturnType<typeof idleWorker>[] = [];
    const factory = vi.fn(() => {
      const made = idleWorker();
      workers.push(made);
      return made.worker;
    });

    supervisor.start(factory, factory, sweepQueue, sweepQueue, 3600, undefined, () => paused);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(factory).toHaveBeenCalledTimes(2);

    paused = true;
    await vi.advanceTimersByTimeAsync(30_000);

    expect(workers[0].close.mock.calls[0]).toEqual([]);
    expect(factory).toHaveBeenCalledTimes(2);
  });
});
