// Proves the organization test runs list asks for device:read before it looks at any device or test run.
import { ForbiddenException } from '@nestjs/common';
import { ContextService } from 'src/common/context/context.service';
import { LoggerService } from 'src/logger/logger.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceTestRunsService } from '../device-test-runs.service';

describe('DeviceTestRunsService.findAllByOrganization', () => {
  const deviceFindUnique = vi.fn();
  const testRunFindMany = vi.fn();
  const testRunCount = vi.fn();
  const requirePermission = vi.fn();
  let service: DeviceTestRunsService;

  beforeEach(() => {
    vi.resetAllMocks();
    testRunFindMany.mockResolvedValue([]);
    testRunCount.mockResolvedValue(0);
    const prisma = {
      device: { findUnique: deviceFindUnique },
      deviceTestRun: { findMany: testRunFindMany, count: testRunCount },
    };
    const contextService = { organizationId: 'org-1', requirePermission };
    service = new DeviceTestRunsService(
      prisma as unknown as PrismaClient,
      contextService as unknown as ContextService,
      { log: vi.fn() } as unknown as LoggerService,
    );
  });

  it('refuses without device:read before it looks up the device or reads any test run', async () => {
    requirePermission.mockImplementation(() => {
      throw new ForbiddenException();
    });

    await expect(service.findAllByOrganization({}, { deviceId: 'device-1' })).rejects.toThrow(ForbiddenException);
    await expect(service.findAllByOrganization({})).rejects.toThrow(ForbiddenException);

    expect(requirePermission).toHaveBeenCalledWith('device', 'read');
    expect(deviceFindUnique).not.toHaveBeenCalled();
    expect(testRunFindMany).not.toHaveBeenCalled();
    expect(testRunCount).not.toHaveBeenCalled();
  });

  it('lists the test runs of the organization devices when device:read is held', async () => {
    const result = await service.findAllByOrganization({});

    expect(requirePermission).toHaveBeenCalledExactlyOnceWith('device', 'read');
    expect(testRunFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ device: { supplierId: 'org-1' } }) }),
    );
    expect(result.data).toEqual([]);
  });
});
