import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useSingleFlight } from '../use-single-flight';

function deferred() {
  let resolve: () => void = () => {};
  let reject: (error: Error) => void = () => {};
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('useSingleFlight', () => {
  it('drops a call made while the previous one is pending', async () => {
    const { result } = renderHook(() => useSingleFlight());
    const pending = deferred();
    const fn = vi.fn(() => pending.promise);

    const first = result.current(fn);
    await result.current(fn);
    pending.resolve();
    await first;

    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('runs again once the previous call has settled, even after a failure', async () => {
    const { result } = renderHook(() => useSingleFlight());
    const failing = deferred();
    const fn = vi.fn().mockReturnValueOnce(failing.promise).mockResolvedValueOnce(undefined);

    const first = result.current(fn);
    failing.reject(new Error('boom'));
    await expect(first).rejects.toThrow('boom');
    await result.current(fn);

    expect(fn).toHaveBeenCalledTimes(2);
  });
});
