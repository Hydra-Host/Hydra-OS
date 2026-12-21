import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { BaremetalRecord } from 'src/devices/baremetal.record';
import { ZoneNotEnrolledError } from 'src/common/errors/zone-not-enrolled.error';
import { ZoneRecord } from 'src/zones/zone.record';
import { ContextService } from 'src/common/context/context.service';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { AgentRevokeRequestService } from '../agent-revoke-request.service';
import { AgentRevokeService } from '../agent-revoke.service';

const ZONE_ID = '00000000-0000-4000-8000-000000000001';
const DEVICE_ID = '11111111-2222-4333-8444-555555555555';

describe('AgentRevokeRequestService', () => {
  let revokeDevice: Mock;
  let revokeZone: Mock;
  let requirePermission: Mock;
  let logger: { log: Mock };
  let service: AgentRevokeRequestService;

  beforeEach(async () => {
    revokeDevice = vi.fn().mockResolvedValue({ planId: 'plan-1' });
    revokeZone = vi.fn().mockResolvedValue({ planId: 'plan-2' });
    requirePermission = vi.fn();
    logger = { log: vi.fn() };
    const module = await Test.createTestingModule({
      providers: [
        AgentRevokeRequestService,
        { provide: AgentRevokeService, useValue: { revokeDevice, revokeZone } },
        {
          provide: ContextService,
          useValue: {
            requirePermission,
            buildAuditPayload: vi.fn().mockReturnValue({ triggeredBy: 'user-1', triggeredByEmail: 'staff@example.com' }),
          },
        },
        { provide: 'LoggerServiceAgentRevokeRequestService', useValue: logger },
      ],
    }).compile();
    service = module.get(AgentRevokeRequestService);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function deviceFound(zoneId: string | null = ZONE_ID) {
    vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue({
      data: { id: DEVICE_ID, zoneId },
    } as unknown as BaremetalRecord);
  }

  it('revokeDevice finds the device, requires device-agent:revoke, calls AgentRevokeService with the device zone and reason staff, and logs the audit payload', async () => {
    deviceFound();

    const result = await service.revokeDevice(DEVICE_ID);

    expect(requirePermission).toHaveBeenCalledWith('device-agent', 'revoke');
    expect(revokeDevice).toHaveBeenCalledExactlyOnceWith({ zoneId: ZONE_ID, deviceId: DEVICE_ID, reason: 'staff' });
    expect(result).toEqual({ planId: 'plan-1' });
    expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('staff@example.com'), 'plan-1');
  });

  it('revokeDevice throws 404 for a device outside the tenant and does not enqueue', async () => {
    vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockRejectedValue(new NotFoundException('Device not found'));

    await expect(service.revokeDevice(DEVICE_ID)).rejects.toThrow(NotFoundException);
    expect(revokeDevice).not.toHaveBeenCalled();
  });

  it('revokeDevice throws when the permission is missing and does not enqueue', async () => {
    deviceFound();
    requirePermission.mockImplementation(() => {
      throw new ForbiddenException('missing device-agent:revoke');
    });

    await expect(service.revokeDevice(DEVICE_ID)).rejects.toThrow(ForbiddenException);
    expect(revokeDevice).not.toHaveBeenCalled();
  });

  it('revokeDevice answers 400 for a device with no zone', async () => {
    deviceFound(null);

    await expect(service.revokeDevice(DEVICE_ID)).rejects.toThrow(BadRequestException);
    expect(revokeDevice).not.toHaveBeenCalled();
  });

  it('revokeZone requires the permission, finds the zone and calls revokeZone', async () => {
    vi.spyOn(ZoneRecord, 'findActiveById').mockResolvedValue({ data: { id: ZONE_ID } } as unknown as ZoneRecord);

    const result = await service.revokeZone(ZONE_ID);

    expect(requirePermission).toHaveBeenCalledWith('device-agent', 'revoke');
    expect(revokeZone).toHaveBeenCalledExactlyOnceWith({ zoneId: ZONE_ID, reason: 'staff' });
    expect(result).toEqual({ planId: 'plan-2' });
  });

  it('revokeZone throws 404 for a missing zone', async () => {
    vi.spyOn(ZoneRecord, 'findActiveById').mockResolvedValue(null);

    await expect(service.revokeZone(ZONE_ID)).rejects.toThrow(NotFoundException);
    expect(revokeZone).not.toHaveBeenCalled();
  });

  it('revokeDevice rethrows a zone that is not enrolled unchanged as a 409', async () => {
    deviceFound();
    const refusal = new ZoneNotEnrolledError(ZONE_ID);
    revokeDevice.mockRejectedValue(refusal);

    const error = await service.revokeDevice(DEVICE_ID).catch((caught: unknown) => caught);

    expect(error).toBe(refusal);
    expect(refusal.getStatus()).toBe(409);
  });

  it('revokeZone rethrows a zone that is not enrolled unchanged as a 409', async () => {
    vi.spyOn(ZoneRecord, 'findActiveById').mockResolvedValue({ data: { id: ZONE_ID } } as unknown as ZoneRecord);
    const refusal = new ZoneNotEnrolledError(ZONE_ID);
    revokeZone.mockRejectedValue(refusal);

    const error = await service.revokeZone(ZONE_ID).catch((caught: unknown) => caught);

    expect(error).toBe(refusal);
    expect(refusal.getStatus()).toBe(409);
  });
});
