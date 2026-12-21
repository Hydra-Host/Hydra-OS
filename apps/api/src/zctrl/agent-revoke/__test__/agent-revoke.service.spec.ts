import { Test } from '@nestjs/testing';
import { beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { ZctrlQueueService } from '../../queue/zctrl-queue.service';
import { AgentRevokeService } from '../agent-revoke.service';

const ZONE_ID = '00000000-0000-4000-8000-000000000001';
const DEVICE_ID = '11111111-2222-4333-8444-555555555555';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('AgentRevokeService', () => {
  let enqueueSagaJob: Mock;
  let service: AgentRevokeService;

  beforeEach(async () => {
    enqueueSagaJob = vi.fn().mockResolvedValue({ id: 'bull-1' });
    const module = await Test.createTestingModule({
      providers: [
        AgentRevokeService,
        { provide: ZctrlQueueService, useValue: { enqueueSagaJob } },
        {
          provide: 'LoggerServiceAgentRevokeService',
          useValue: { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), verbose: vi.fn() },
        },
      ],
    }).compile();
    service = module.get(AgentRevokeService);
  });

  it('revokeDevice enqueues agent_revoke with the device scope, a fresh uuid plan id and the device id in the device slot', async () => {
    const { planId } = await service.revokeDevice({ zoneId: ZONE_ID, deviceId: DEVICE_ID, reason: 'staff' });

    expect(planId).toMatch(UUID);
    expect(enqueueSagaJob).toHaveBeenCalledExactlyOnceWith(
      ZONE_ID,
      'agent_revoke',
      planId,
      { scope: 'device', device_id: DEVICE_ID, reason: 'staff' },
      DEVICE_ID,
    );
  });

  it('revokeZone enqueues the zone scope with the zone id in the device slot', async () => {
    const { planId } = await service.revokeZone({ zoneId: ZONE_ID, reason: 'staff' });

    expect(enqueueSagaJob).toHaveBeenCalledExactlyOnceWith(
      ZONE_ID,
      'agent_revoke',
      planId,
      { scope: 'zone', reason: 'staff' },
      ZONE_ID,
    );
  });

  it('two calls use two plan ids', async () => {
    const first = await service.revokeZone({ zoneId: ZONE_ID, reason: 'staff' });
    const second = await service.revokeZone({ zoneId: ZONE_ID, reason: 'staff' });

    expect(first.planId).not.toBe(second.planId);
  });

  it('an enqueue error propagates', async () => {
    enqueueSagaJob.mockRejectedValue(new Error('zone not enrolled'));

    await expect(service.revokeDevice({ zoneId: ZONE_ID, deviceId: DEVICE_ID, reason: 'staff' })).rejects.toThrow(
      'zone not enrolled',
    );
  });
});
