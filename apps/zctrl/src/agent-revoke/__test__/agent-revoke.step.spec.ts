import { describe, expect, it, vi } from 'vitest';

import { FRESH_PLAN_ID_SAGAS, LOCKLESS_SAGAS } from '../../bullmq/bullmq.types';
import type { SagaContext } from '../../saga-framework/saga.types';
import { AgentRevokeStep } from '../agent-revoke.step';

const DEVICE_ID = '11111111-2222-4333-8444-555555555555';

function ctx<P>(payload: P): SagaContext<P> {
  return {
    planId: 'plan-1',
    stepName: 'revoke_agent_tokens',
    deviceId: DEVICE_ID,
    payload,
    jobId: 'job-1',
    attempt: 1,
    metadata: {},
    stepResults: {},
  };
}

function tokens() {
  return {
    revokeDevice: vi.fn(async (_deviceId: string, _jobId?: string) => ({ revokedTokens: 2, cancelledSessions: 1 })),
    revokeAllDevices: vi.fn(async (_jobId?: string) => ({ revokedTokens: 7, cancelledSessions: 3 })),
  };
}

describe('AgentRevokeStep', () => {
  it('a device scope calls revokeDevice with the device id and returns the counts', async () => {
    const service = tokens();

    const result = await new AgentRevokeStep(service).execute(
      ctx({ scope: 'device' as const, device_id: DEVICE_ID, reason: 'staff' as const }),
    );

    expect(service.revokeDevice).toHaveBeenCalledExactlyOnceWith(DEVICE_ID, 'job-1');
    expect(service.revokeAllDevices).not.toHaveBeenCalled();
    expect(result).toEqual({ scope: 'device', revoked_tokens: 2, cancelled_sessions: 1 });
  });

  it('a zone scope calls revokeAllDevices', async () => {
    const service = tokens();

    const result = await new AgentRevokeStep(service).execute(
      ctx({ scope: 'zone' as const, reason: 'decommissioned' as const }),
    );

    expect(service.revokeAllDevices).toHaveBeenCalledExactlyOnceWith('job-1');
    expect(service.revokeDevice).not.toHaveBeenCalled();
    expect(result).toEqual({ scope: 'zone', revoked_tokens: 7, cancelled_sessions: 3 });
  });
});

describe('agent_revoke queue sets', () => {
  it('is lockless and has a fresh plan id for each job', () => {
    expect(LOCKLESS_SAGAS.has('agent_revoke')).toBe(true);
    expect(FRESH_PLAN_ID_SAGAS.has('agent_revoke')).toBe(true);
  });
});
