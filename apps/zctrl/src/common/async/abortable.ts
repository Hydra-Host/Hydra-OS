import { sleep as utilsSleep } from '@repo/utils';

// The utils sleep rejects with the abort reason; this one resolves on abort instead.
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return utilsSleep(ms, signal).catch((error: unknown) => {
    if (signal?.aborted && error === signal.reason) return;
    throw error;
  });
}

// Settles as the promise does, or resolves once the signal aborts, whichever comes first. The abort
// listener is removed on every path; the promise itself is not cancelled.
export async function resolveOnAbort(promise: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  let onAbort: () => void = () => undefined;
  const aborted = new Promise<void>((resolve) => {
    onAbort = resolve;
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}
