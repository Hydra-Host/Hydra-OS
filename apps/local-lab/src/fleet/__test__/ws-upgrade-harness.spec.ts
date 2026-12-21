// Proves that firstOutcome of the upgrade harness names a missing outcome before the test limit,
// and that an outcome leaves no timer behind. Fake timers stand in for the wait.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { firstOutcome, OUTCOME_LIMIT_MS, socketPair } from './ws-upgrade-harness';

describe('firstOutcome', () => {
  let pair: Awaited<ReturnType<typeof socketPair>>;

  beforeEach(async () => {
    pair = await socketPair();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    vi.useRealTimers();
    pair.close();
  });

  it('rejects with the missing outcome when the handler sends nothing and keeps the socket', async () => {
    const outcome = firstOutcome(pair.client);
    const rejection = expect(outcome).rejects.toThrow(
      `no upgrade outcome in ${OUTCOME_LIMIT_MS} ms: the handler sent no status line and kept the socket`,
    );

    vi.advanceTimersByTime(OUTCOME_LIMIT_MS);

    await rejection;
    expect(OUTCOME_LIMIT_MS).toBeLessThan(5_000);
  });

  it('resolves with the status line and clears its timer', async () => {
    const outcome = firstOutcome(pair.client);

    pair.accepted.write('HTTP/1.1 403 Forbidden\r\n\r\n');

    await expect(outcome).resolves.toBe('HTTP/1.1 403 Forbidden');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('resolves as destroyed when the handler destroys the socket', async () => {
    const outcome = firstOutcome(pair.client);

    pair.accepted.destroy();

    await expect(outcome).resolves.toBe('destroyed');
    expect(vi.getTimerCount()).toBe(0);
  });
});
