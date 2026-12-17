// proves the shared audit line keeps the format hydra-ops and hydra-infra logged before they shared it.
import { describe, expect, it, vi } from 'vitest';

import { logPluginMutation } from '../plugin-mutation-log';

describe('logPluginMutation', () => {
  it('writes one line suffixed with the acting user', () => {
    const log = vi.fn();
    const buildAuditPayload = vi.fn(() => ({ triggeredBy: 'user-1', triggeredByEmail: 'admin@hydrahost.test' }));

    logPluginMutation({ log }, { buildAuditPayload } as never, 'Deployment key revoked id=k1');

    expect(log).toHaveBeenCalledExactlyOnceWith('Deployment key revoked id=k1 | actor=admin@hydrahost.test (user-1)');
  });
});
