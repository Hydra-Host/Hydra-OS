import { describe, expect, it } from 'vitest';
import { isNetworkFailure, submitSafely } from '../submit-safely';

describe('submitSafely', () => {
  it('absorbs a rejected ts-rest error response', async () => {
    const submit = submitSafely(() => Promise.reject({ status: 409, body: {} }));
    await expect(submit()).resolves.toBeUndefined();
  });

  it('absorbs a fetch that got no response', async () => {
    const submit = submitSafely(() => Promise.reject(new TypeError('Failed to fetch')));
    await expect(submit()).resolves.toBeUndefined();
  });

  it('rethrows any other error unchanged', async () => {
    const boom = new Error('boom');
    const submit = submitSafely(() => Promise.reject(boom));
    await expect(submit()).rejects.toBe(boom);
  });

  it('passes its arguments to the wrapped submit', async () => {
    const seen: unknown[] = [];
    const submit = submitSafely(async (a: number, b: string) => {
      seen.push(a, b);
    });
    await submit(1, 'x');
    expect(seen).toEqual([1, 'x']);
  });
});

describe('isNetworkFailure', () => {
  it.each(['Failed to fetch', 'NetworkError when attempting to fetch resource.', 'Load failed'])(
    'accepts the TypeError "%s"',
    (message) => {
      expect(isNetworkFailure(new TypeError(message))).toBe(true);
    },
  );

  it('refuses another TypeError and a plain Error with a network message', () => {
    expect(isNetworkFailure(new TypeError('x is not a function'))).toBe(false);
    expect(isNetworkFailure(new Error('Failed to fetch'))).toBe(false);
  });
});
