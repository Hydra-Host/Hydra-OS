// Characterizes sleep(): unlike the @repo/utils sleep it resolves, never rejects, on abort, and an abort
// cuts the wait short without leaving a timer or listener behind.
import { getEventListeners } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveOnAbort, sleep } from '../abortable';

const reasons: [string, (controller: AbortController) => void][] = [
  ['no reason', (controller) => controller.abort()],
  ['an Error reason', (controller) => controller.abort(new Error('stop'))],
  ['a string reason', (controller) => controller.abort('stop')],
];

function abortListeners(signal: AbortSignal): number {
  return getEventListeners(signal, 'abort').length;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('sleep', () => {
  it('resolves once the delay elapses without a signal', async () => {
    let settled = false;
    const done = sleep(1000).then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(settled).toBe(true);
  });

  it('resolves once the delay elapses with a live signal and leaves no timer or listener', async () => {
    const controller = new AbortController();
    let settled = false;
    const done = sleep(1000, controller.signal).then(() => {
      settled = true;
    });

    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(settled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(abortListeners(controller.signal)).toBe(0);
  });

  it('resolves to undefined', async () => {
    const done = sleep(10);
    await vi.advanceTimersByTimeAsync(10);
    await expect(done).resolves.toBeUndefined();
  });

  it.each(reasons)('resolves immediately and arms no timer when already aborted with %s', async (_label, abort) => {
    const controller = new AbortController();
    abort(controller);

    await expect(sleep(60_000, controller.signal)).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    expect(abortListeners(controller.signal)).toBe(0);
  });

  it.each(reasons)('resolves early and clears its timer when aborted mid-wait with %s', async (_label, abort) => {
    const controller = new AbortController();
    let settled = false;
    const done = sleep(60_000, controller.signal).then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(10);
    expect(settled).toBe(false);
    expect(abortListeners(controller.signal)).toBe(1);
    abort(controller);
    await done;
    expect(settled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(abortListeners(controller.signal)).toBe(0);
  });

  it('detaches its abort listener when the delay elapses first', async () => {
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const done = sleep(100, controller.signal);

    await vi.advanceTimersByTimeAsync(100);
    await done;
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
    expect(abortListeners(controller.signal)).toBe(0);
  });

  it('has no late effect when the signal aborts after the delay resolved it', async () => {
    const controller = new AbortController();
    const done = sleep(100, controller.signal);

    await vi.advanceTimersByTimeAsync(100);
    await expect(done).resolves.toBeUndefined();
    expect(() => controller.abort()).not.toThrow();
    expect(vi.getTimerCount()).toBe(0);
    await expect(done).resolves.toBeUndefined();
  });

  it('raises no unhandled rejection when an unobserved sleep is aborted', async () => {
    vi.useRealTimers();
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const controller = new AbortController();
      void sleep(60_000, controller.signal);
      controller.abort(new Error('stop'));
      const preAborted = new AbortController();
      preAborted.abort('stop');
      void sleep(60_000, preAborted.signal);
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off('unhandledRejection', unhandled);
    }

    expect(unhandled).not.toHaveBeenCalled();
  });

  it.each([
    ['without a signal', (): AbortSignal | undefined => undefined],
    ['with a live signal', (): AbortSignal | undefined => new AbortController().signal],
  ])('propagates a failure that is not the abort reason %s', async (_label, makeSignal) => {
    const failure = new Error('timer unavailable');
    vi.spyOn(globalThis, 'setTimeout').mockImplementationOnce(() => {
      throw failure;
    });

    await expect(sleep(100, makeSignal())).rejects.toBe(failure);
  });

  it('resolves when any source of a composite signal aborts', async () => {
    const shutdown = new AbortController();
    const wake = new AbortController();
    const signal = AbortSignal.any([shutdown.signal, wake.signal]);
    let settled = false;
    const done = sleep(60_000, signal).then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(10);
    expect(settled).toBe(false);
    wake.abort();
    await done;
    expect(settled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await expect(sleep(60_000, signal)).resolves.toBeUndefined();
    expect(shutdown.signal.aborted).toBe(false);
  });

  it('ends a signalled polling loop within one interval of the abort', async () => {
    const controller = new AbortController();
    let polls = 0;
    const loop = (async () => {
      while (!controller.signal.aborted) {
        polls += 1;
        await sleep(1000, controller.signal);
      }
    })();

    await vi.advanceTimersByTimeAsync(3500);
    expect(polls).toBe(4);
    controller.abort(new Error('shutdown'));
    await loop;
    expect(polls).toBe(4);
    expect(vi.getTimerCount()).toBe(0);
    expect(abortListeners(controller.signal)).toBe(0);
  });

  it('treats a zero delay as a timer tick, not a synchronous return', async () => {
    let settled = false;
    const done = sleep(0).then(() => {
      settled = true;
    });

    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    await done;
    expect(settled).toBe(true);
  });
});

describe('resolveOnAbort', () => {
  it('resolves when the promise resolves first and removes its abort listener', async () => {
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');

    await expect(resolveOnAbort(Promise.resolve(), controller.signal)).resolves.toBeUndefined();

    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  it('resolves once the signal aborts while the promise is still pending', async () => {
    const controller = new AbortController();
    const raced = resolveOnAbort(new Promise<void>(() => {}), controller.signal);

    controller.abort();

    await expect(raced).resolves.toBeUndefined();
  });

  it('resolves at once and adds no listener when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const add = vi.spyOn(controller.signal, 'addEventListener');

    await expect(resolveOnAbort(new Promise<void>(() => {}), controller.signal)).resolves.toBeUndefined();

    expect(add).not.toHaveBeenCalled();
  });

  it('rejects with the same value when the promise rejects first and removes its abort listener', async () => {
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const failure = new Error('sleep failed');

    await expect(resolveOnAbort(Promise.reject(failure), controller.signal)).rejects.toBe(failure);

    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  it('passes a non-Error rejection through unchanged', async () => {
    const rejection: Promise<void> = Promise.reject('boom');

    await expect(resolveOnAbort(rejection, new AbortController().signal)).rejects.toBe('boom');
  });
});
