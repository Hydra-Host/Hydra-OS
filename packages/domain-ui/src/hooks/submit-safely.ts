import { isTsRestErrorResponse } from './api-errors';

// What fetch rejects with when the request never got a response (Chromium, Firefox, Safari).
const NETWORK_FAILURE_MESSAGES = new Set([
  'Failed to fetch',
  'NetworkError when attempting to fetch resource.',
  'Load failed',
]);

export function isNetworkFailure(error: unknown): boolean {
  return error instanceof TypeError && NETWORK_FAILURE_MESSAGES.has(error.message);
}

// The global MutationCache onError already surfaced ts-rest error responses and dropped fetches;
// absorbing them here stops the leftover unhandled promise rejection. Anything else is rethrown.
export function submitSafely<A extends unknown[]>(
  submit: (...args: A) => Promise<unknown>,
): (...args: A) => Promise<void> {
  return async (...args: A) => {
    try {
      await submit(...args);
    } catch (error) {
      if (!isTsRestErrorResponse(error) && !isNetworkFailure(error)) throw error;
    }
  };
}
