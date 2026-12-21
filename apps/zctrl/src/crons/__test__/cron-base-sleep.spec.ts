// PeriodicTask's interruptible sleep: prompt stop, idempotent shutdown, no retained waiters, fast paths, error logging.
// Fake timers; the abortable sleep and the logger are wrapped in spies so calls are observable.
import { getEventListeners } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { track } from '../../__test__/track-settled.js';
import { sleep } from '../../common/async/abortable.js';
import { logError, logInfo } from '../../logger/logger.service.js';
import { PeriodicTask, resetStopGraceMsForTests, type CronSpec } from '../cron-base.js';

vi.mock('../../common/async/abortable.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../common/async/abortable.js')>();
  return { ...actual, sleep: vi.fn(actual.sleep) };
});

vi.mock('../../logger/logger.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../logger/logger.service.js')>();
  return {
    ...actual,
    logError: vi.fn(async () => undefined),
    logInfo: vi.fn(async () => undefined),
  };
});

const sleepSpy = vi.mocked(sleep);
const logErrorSpy = vi.mocked(logError);
const logInfoSpy = vi.mocked(logInfo);

function makeSpec(overrides: Partial<CronSpec> & Pick<CronSpec, 'run'>): CronSpec {
  return { name: 'test_cron', intervalMs: 60_000, ...overrides };
}

function retainedWaiters(task: PeriodicTask): number {
  const values: unknown[] = Object.values(task);
  let total = 0;
  for (const value of values) {
    if (Array.isArray(value)) total += value.length;
    if (value instanceof AbortController) total += getEventListeners(value.signal, 'abort').length;
  }
  return total;
}

beforeEach(() => {
  vi.useFakeTimers();
  sleepSpy.mockClear();
  logErrorSpy.mockClear();
  logInfoSpy.mockClear();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  resetStopGraceMsForTests();
});

describe('PeriodicTask sleep and shutdown', () => {
  it('stop during the initial delay returns without waiting for the delay or the grace window', async () => {
    const run = vi.fn(async () => undefined);
    const task = new PeriodicTask(makeSpec({ run, initialDelayMs: 60_000 }));
    await task.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sleepSpy).toHaveBeenCalledTimes(1);

    const stopping = track(task.stop());
    await vi.advanceTimersByTimeAsync(0);

    expect(stopping.settled()).toBe(true);
    expect(run).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(retainedWaiters(task)).toBe(0);
  });

  it('stop during the interval sleep returns without waiting for the interval or the grace window', async () => {
    const run = vi.fn(async () => undefined);
    const task = new PeriodicTask(makeSpec({ run }));
    await task.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);

    const stopping = track(task.stop());
    await vi.advanceTimersByTimeAsync(0);

    expect(stopping.settled()).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(retainedWaiters(task)).toBe(0);
  });

  it('repeated and concurrent stops are safe and leave nothing pending', async () => {
    const run = vi.fn(async () => undefined);
    const task = new PeriodicTask(makeSpec({ run }));
    await task.start();
    await vi.advanceTimersByTimeAsync(60_000);

    const first = track(task.stop());
    const second = track(task.stop());
    await vi.advanceTimersByTimeAsync(0);
    const third = track(task.stop());
    await vi.advanceTimersByTimeAsync(0);

    expect([first.settled(), second.settled(), third.settled()]).toEqual([true, true, true]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(retainedWaiters(task)).toBe(0);
  });

  it('retains no waiters, listeners or timers across many iterations', async () => {
    const waiterSamples: number[] = [];
    const timerSamples: number[] = [];
    const run = vi.fn(async () => {
      waiterSamples.push(retainedWaiters(task));
      timerSamples.push(vi.getTimerCount());
    });
    const task = new PeriodicTask(makeSpec({ run, intervalMs: 1_000 }));
    await task.start();
    await vi.advanceTimersByTimeAsync(50 * 1_000);

    expect(run).toHaveBeenCalledTimes(50);
    expect(new Set(waiterSamples)).toEqual(new Set([0]));
    expect(new Set(timerSamples).size).toBe(1);

    await vi.advanceTimersByTimeAsync(500);
    expect(retainedWaiters(task)).toBe(1);
    await task.stop();
    expect(retainedWaiters(task)).toBe(0);
  });

  it('a zero-length sleep runs immediately without scheduling a sleep', async () => {
    const run = vi.fn(async () => {
      if (run.mock.calls.length === 3) void task.stop();
    });
    const task = new PeriodicTask(makeSpec({ run, intervalMs: 0 }));
    await task.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(run).toHaveBeenCalledTimes(3);
    expect(sleepSpy).not.toHaveBeenCalled();
    expect(logInfoSpy).toHaveBeenCalledWith("cron 'test_cron' loop exited cleanly", { jobId: 'cron-test_cron' });
  });

  it('a task already shut down returns from the initial delay without scheduling a sleep', async () => {
    const run = vi.fn(async () => undefined);
    const task = new PeriodicTask(makeSpec({ run, initialDelayMs: 60_000 }));
    await task.stop();
    await task.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(sleepSpy).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(logInfoSpy).not.toHaveBeenCalled();
  });

  it('an error thrown by run is logged with the failure count and the loop keeps going', async () => {
    const run = vi.fn(async () => {
      throw new Error('boom');
    });
    const task = new PeriodicTask(makeSpec({ run }));
    await task.start();
    await vi.advanceTimersByTimeAsync(120_000);

    expect(run).toHaveBeenCalledTimes(2);
    expect(logErrorSpy.mock.calls).toEqual([
      ['cron \'test_cron\' iteration failed (failures=1): Error("boom")', { jobId: 'cron-test_cron' }],
      ['cron \'test_cron\' iteration failed (failures=2): Error("boom")', { jobId: 'cron-test_cron' }],
    ]);
    expect(task.state.lastError).toBe('Error("boom")');
    expect(task.state.consecutiveFailures).toBe(2);
    expect(task.state.lastSuccessAt).toBeNull();

    const stopping = track(task.stop());
    await vi.advanceTimersByTimeAsync(0);
    expect(stopping.settled()).toBe(true);
  });

  it('an enabledWhen error is logged and the iteration is skipped', async () => {
    const run = vi.fn(async () => undefined);
    const task = new PeriodicTask(
      makeSpec({
        run,
        enabledWhen: () => {
          throw new Error('gate broken');
        },
      }),
    );
    await task.start();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(run).not.toHaveBeenCalled();
    expect(logErrorSpy.mock.calls).toEqual([
      ['cron \'test_cron\' enabledWhen raised Error("gate broken"), skipping iteration', { jobId: 'cron-test_cron' }],
    ]);
    await task.stop();
  });
});
