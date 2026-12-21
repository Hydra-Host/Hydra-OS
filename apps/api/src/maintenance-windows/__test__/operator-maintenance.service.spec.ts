// Proves each maintenance window route checks its operator key before any read or write, answers 404 for a
// missing server, zone or open window, and logs every change with the actor. The records are spied, not mocked.
import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { DeviceRole } from '@repo/database';
import type { ContextService } from 'src/common/context/context.service';
import type { LoggerService } from 'src/logger/logger.service';
import type { PrismaClient } from 'src/prisma/prisma.client';
import { ZoneRecord } from 'src/zones/zone.record';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceMaintenanceRecord } from '../device-maintenance.record';
import { MaintenanceServerRecord } from '../maintenance-server.record';
import { OperatorMaintenanceService } from '../operator-maintenance.service';
import { ZoneMaintenanceRecord } from '../zone-maintenance.record';

const DEVICE_ID = '11111111-1111-4111-8111-111111111111';
const ZONE_ID = 'zone-1';
const ACTOR_ID = 'user-staff';
const ENABLED_AT = new Date('2026-12-01T10:00:00.000Z');

function deviceRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'window-1',
    deviceId: DEVICE_ID,
    reason: 'RMA',
    message: 'Replacing a DIMM',
    expectedEndAt: new Date('2026-12-02T10:00:00.000Z'),
    enabledAt: ENABLED_AT,
    enabledBy: ACTOR_ID,
    disabledAt: null,
    disabledBy: null,
    createdAt: ENABLED_AT,
    updatedAt: ENABLED_AT,
    ...overrides,
  };
}

function zoneRow(overrides: Record<string, unknown> = {}) {
  const { deviceId: _deviceId, ...rest } = deviceRow(overrides);
  return { ...rest, zoneId: ZONE_ID };
}

const ZONE_ROW = {
  id: ZONE_ID,
  uuidSuffix: null,
  internalName: null,
  name: 'Zone 1',
  organizationId: 'org-operator',
  approvalState: 'APPROVED',
  createdAt: ENABLED_AT,
  updatedAt: ENABLED_AT,
  deletedAt: null,
};

const ROUTES: [string, (service: OperatorMaintenanceService) => Promise<unknown>, string, string][] = [
  ['enableServer', (s) => s.enableServer(DEVICE_ID, { reason: 'RMA' }), 'admin.servers', 'maintenance'],
  ['disableServer', (s) => s.disableServer(DEVICE_ID), 'admin.servers', 'maintenance'],
  ['updateServer', (s) => s.updateServer(DEVICE_ID, { reason: 'RMA' }), 'admin.servers', 'maintenance'],
  ['getServerStatus', (s) => s.getServerStatus(DEVICE_ID), 'admin.servers', 'read'],
  ['listServerHistory', (s) => s.listServerHistory(DEVICE_ID), 'admin.servers', 'read'],
  ['enableZone', (s) => s.enableZone(ZONE_ID, { reason: 'Power work' }), 'admin.zones', 'maintenance'],
  ['disableZone', (s) => s.disableZone(ZONE_ID), 'admin.zones', 'maintenance'],
  ['updateZone', (s) => s.updateZone(ZONE_ID, { reason: 'Power work' }), 'admin.zones', 'maintenance'],
  ['getZoneStatus', (s) => s.getZoneStatus(ZONE_ID), 'admin.zones', 'read'],
  ['listZoneHistory', (s) => s.listZoneHistory(ZONE_ID), 'admin.zones', 'read'],
];

describe('OperatorMaintenanceService', () => {
  let service: OperatorMaintenanceService;
  let contextService: {
    requireOperatorPermission: ReturnType<typeof vi.fn>;
    userId: string;
    buildAuditPayload: ReturnType<typeof vi.fn>;
  };
  let prisma: { user: { findMany: ReturnType<typeof vi.fn> } };
  let logger: { log: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    contextService = {
      requireOperatorPermission: vi.fn(),
      userId: ACTOR_ID,
      buildAuditPayload: vi.fn().mockReturnValue({
        triggeredBy: ACTOR_ID,
        triggeredByEmail: 'staff@hydra.test',
        organizationId: 'org-operator',
      }),
    };
    prisma = { user: { findMany: vi.fn().mockResolvedValue([{ id: ACTOR_ID, email: 'staff@hydra.test' }]) } };
    logger = { log: vi.fn() };
    service = new OperatorMaintenanceService(
      prisma as unknown as PrismaClient,
      contextService as unknown as ContextService,
      logger as unknown as LoggerService,
    );

    vi.spyOn(MaintenanceServerRecord, 'requireLiveUnscoped').mockResolvedValue(
      MaintenanceServerRecord.fromRow({ id: DEVICE_ID, role: DeviceRole.Server, deletedAt: null }),
    );
    vi.spyOn(ZoneRecord, 'findOneUnscoped').mockResolvedValue(ZoneRecord.fromRow(ZONE_ROW));
    vi.spyOn(DeviceMaintenanceRecord, 'open').mockResolvedValue(DeviceMaintenanceRecord.fromRow(deviceRow()));
    vi.spyOn(DeviceMaintenanceRecord, 'closeActive').mockResolvedValue(
      DeviceMaintenanceRecord.fromRow(deviceRow({ disabledAt: ENABLED_AT, disabledBy: ACTOR_ID })),
    );
    vi.spyOn(DeviceMaintenanceRecord, 'updateActive').mockResolvedValue(DeviceMaintenanceRecord.fromRow(deviceRow()));
    vi.spyOn(DeviceMaintenanceRecord, 'findActive').mockResolvedValue(DeviceMaintenanceRecord.fromRow(deviceRow()));
    vi.spyOn(DeviceMaintenanceRecord, 'listHistory').mockResolvedValue([
      DeviceMaintenanceRecord.fromRow(deviceRow()),
    ]);
    vi.spyOn(ZoneMaintenanceRecord, 'open').mockResolvedValue(ZoneMaintenanceRecord.fromRow(zoneRow()));
    vi.spyOn(ZoneMaintenanceRecord, 'closeActive').mockResolvedValue(
      ZoneMaintenanceRecord.fromRow(zoneRow({ disabledAt: ENABLED_AT, disabledBy: ACTOR_ID })),
    );
    vi.spyOn(ZoneMaintenanceRecord, 'updateActive').mockResolvedValue(ZoneMaintenanceRecord.fromRow(zoneRow()));
    vi.spyOn(ZoneMaintenanceRecord, 'findActive').mockResolvedValue(ZoneMaintenanceRecord.fromRow(zoneRow()));
    vi.spyOn(ZoneMaintenanceRecord, 'listHistory').mockResolvedValue([ZoneMaintenanceRecord.fromRow(zoneRow())]);
  });

  afterEach(() => vi.restoreAllMocks());

  describe.each(ROUTES)('%s', (_name, call, resource, action) => {
    it(`checks ${resource}:${action} for the operator audience`, async () => {
      await call(service);

      expect(contextService.requireOperatorPermission).toHaveBeenCalledWith(resource, action);
    });

    it('answers 403 before any lookup or write when the permission is missing', async () => {
      contextService.requireOperatorPermission.mockImplementation(() => {
        throw new ForbiddenException('Operator access required');
      });

      await expect(call(service)).rejects.toBeInstanceOf(ForbiddenException);

      expect(MaintenanceServerRecord.requireLiveUnscoped).not.toHaveBeenCalled();
      expect(ZoneRecord.findOneUnscoped).not.toHaveBeenCalled();
      expect(DeviceMaintenanceRecord.open).not.toHaveBeenCalled();
      expect(DeviceMaintenanceRecord.closeActive).not.toHaveBeenCalled();
      expect(DeviceMaintenanceRecord.updateActive).not.toHaveBeenCalled();
      expect(ZoneMaintenanceRecord.open).not.toHaveBeenCalled();
      expect(ZoneMaintenanceRecord.closeActive).not.toHaveBeenCalled();
      expect(ZoneMaintenanceRecord.updateActive).not.toHaveBeenCalled();
    });
  });

  describe('missing targets', () => {
    it.each(ROUTES.filter(([name]) => name.endsWith('Server')))(
      '%s answers 404 for an unknown server and never touches a window',
      async (_name, call) => {
        vi.mocked(MaintenanceServerRecord.requireLiveUnscoped).mockRejectedValue(
          new NotFoundException('Device not found'),
        );

        await expect(call(service)).rejects.toBeInstanceOf(NotFoundException);

        expect(DeviceMaintenanceRecord.open).not.toHaveBeenCalled();
        expect(DeviceMaintenanceRecord.closeActive).not.toHaveBeenCalled();
      },
    );

    it.each(ROUTES.filter(([name]) => name.endsWith('Zone')))(
      '%s answers 404 for an unknown or deleted zone and never touches a window',
      async (_name, call) => {
        vi.mocked(ZoneRecord.findOneUnscoped).mockResolvedValue(null);

        await expect(call(service)).rejects.toBeInstanceOf(NotFoundException);

        expect(ZoneRecord.findOneUnscoped).toHaveBeenCalledWith({ where: { id: ZONE_ID, deletedAt: null } });
        expect(ZoneMaintenanceRecord.open).not.toHaveBeenCalled();
        expect(ZoneMaintenanceRecord.closeActive).not.toHaveBeenCalled();
      },
    );
  });

  describe('server windows', () => {
    it('opens a window for the acting user and returns it with the actor email', async () => {
      const result = await service.enableServer(DEVICE_ID, {
        reason: 'RMA',
        message: 'Replacing a DIMM',
        expectedEndAt: '2026-12-02T10:00:00.000Z',
      });

      expect(DeviceMaintenanceRecord.open).toHaveBeenCalledWith(DEVICE_ID, {
        reason: 'RMA',
        message: 'Replacing a DIMM',
        expectedEndAt: new Date('2026-12-02T10:00:00.000Z'),
        userId: ACTOR_ID,
      });
      expect(result.active).toMatchObject({
        id: 'window-1',
        deviceId: DEVICE_ID,
        reason: 'RMA',
        message: 'Replacing a DIMM',
        expectedEndAt: '2026-12-02T10:00:00.000Z',
        enabledByEmail: 'staff@hydra.test',
        disabledAt: null,
        disabledByEmail: null,
      });
    });

    it('lets a second open window answer 409', async () => {
      vi.mocked(DeviceMaintenanceRecord.open).mockRejectedValue(new ConflictException('Server is already in maintenance'));

      await expect(service.enableServer(DEVICE_ID, { reason: 'RMA' })).rejects.toBeInstanceOf(ConflictException);
      expect(logger.log).not.toHaveBeenCalled();
    });

    it('logs the enable with the reason stripped of control characters and the actor', async () => {
      await service.enableServer(DEVICE_ID, { reason: 'RMA\nforged line' });

      expect(logger.log).toHaveBeenCalledWith(
        `Server ${DEVICE_ID} maintenance enabled | reason="RMAforged line" | actor=staff@hydra.test (${ACTOR_ID})`,
      );
      expect(contextService.buildAuditPayload).toHaveBeenCalled();
    });

    it('closes the open window for the acting user and answers an empty status', async () => {
      await expect(service.disableServer(DEVICE_ID)).resolves.toEqual({ active: null });

      expect(DeviceMaintenanceRecord.closeActive).toHaveBeenCalledWith(DEVICE_ID, ACTOR_ID);
      expect(logger.log).toHaveBeenCalledWith(
        `Server ${DEVICE_ID} maintenance disabled | actor=staff@hydra.test (${ACTOR_ID})`,
      );
    });

    it('answers 404 when disabling a server with no open window', async () => {
      vi.mocked(DeviceMaintenanceRecord.closeActive).mockResolvedValue(null);

      await expect(service.disableServer(DEVICE_ID)).rejects.toBeInstanceOf(NotFoundException);
      expect(logger.log).not.toHaveBeenCalled();
    });

    it('maps an update body to a patch, parsing dates and keeping null as a clear', async () => {
      await service.updateServer(DEVICE_ID, { reason: 'Shipped', expectedEndAt: null, message: null });
      expect(DeviceMaintenanceRecord.updateActive).toHaveBeenLastCalledWith(DEVICE_ID, {
        reason: 'Shipped',
        expectedEndAt: null,
        message: null,
      });

      await service.updateServer(DEVICE_ID, { expectedEndAt: '2026-12-03T00:00:00.000Z' });
      expect(DeviceMaintenanceRecord.updateActive).toHaveBeenLastCalledWith(DEVICE_ID, {
        reason: undefined,
        expectedEndAt: new Date('2026-12-03T00:00:00.000Z'),
        message: undefined,
      });
      expect(logger.log).toHaveBeenCalledWith(
        `Server ${DEVICE_ID} maintenance updated | actor=staff@hydra.test (${ACTOR_ID})`,
      );
    });

    it('answers 404 when updating a server with no open window', async () => {
      vi.mocked(DeviceMaintenanceRecord.updateActive).mockResolvedValue(null);

      await expect(service.updateServer(DEVICE_ID, { reason: 'x' })).rejects.toBeInstanceOf(NotFoundException);
    });

    it('answers a null status when no window is open and logs nothing', async () => {
      vi.mocked(DeviceMaintenanceRecord.findActive).mockResolvedValue(null);

      await expect(service.getServerStatus(DEVICE_ID)).resolves.toEqual({ active: null });
      expect(logger.log).not.toHaveBeenCalled();
    });

    it('lists the history newest first with the enabling and disabling emails, falling back to the user id', async () => {
      vi.mocked(DeviceMaintenanceRecord.listHistory).mockResolvedValue([
        DeviceMaintenanceRecord.fromRow(deviceRow({ id: 'w2', disabledAt: ENABLED_AT, disabledBy: 'deleted-user' })),
        DeviceMaintenanceRecord.fromRow(deviceRow({ id: 'w1' })),
      ]);

      const { records } = await service.listServerHistory(DEVICE_ID);

      expect(records.map((record) => record.id)).toEqual(['w2', 'w1']);
      expect(records[0]).toMatchObject({
        enabledByEmail: 'staff@hydra.test',
        disabledByEmail: 'deleted-user',
        disabledAt: ENABLED_AT.toISOString(),
      });
      expect(prisma.user.findMany).toHaveBeenCalledWith({
        where: { id: { in: [ACTOR_ID, 'deleted-user'] } },
        select: { id: true, email: true },
      });
    });
  });

  describe('zone windows', () => {
    it('opens a window for the acting user and returns it with the actor email', async () => {
      const result = await service.enableZone(ZONE_ID, { reason: 'Power work', message: 'Back soon' });

      expect(ZoneMaintenanceRecord.open).toHaveBeenCalledWith(ZONE_ID, {
        reason: 'Power work',
        message: 'Back soon',
        expectedEndAt: undefined,
        userId: ACTOR_ID,
      });
      expect(result.active).toMatchObject({ zoneId: ZONE_ID, enabledByEmail: 'staff@hydra.test' });
      expect(logger.log).toHaveBeenCalledWith(
        `Zone ${ZONE_ID} maintenance enabled | reason="Power work" | actor=staff@hydra.test (${ACTOR_ID})`,
      );
    });

    it('lets a second open window answer 409', async () => {
      vi.mocked(ZoneMaintenanceRecord.open).mockRejectedValue(new ConflictException('Zone is already in maintenance'));

      await expect(service.enableZone(ZONE_ID, { reason: 'x' })).rejects.toBeInstanceOf(ConflictException);
    });

    it('closes the open window and logs the actor', async () => {
      await expect(service.disableZone(ZONE_ID)).resolves.toEqual({ active: null });

      expect(ZoneMaintenanceRecord.closeActive).toHaveBeenCalledWith(ZONE_ID, ACTOR_ID);
      expect(logger.log).toHaveBeenCalledWith(
        `Zone ${ZONE_ID} maintenance disabled | actor=staff@hydra.test (${ACTOR_ID})`,
      );
    });

    it('answers 404 when disabling or updating a zone with no open window', async () => {
      vi.mocked(ZoneMaintenanceRecord.closeActive).mockResolvedValue(null);
      vi.mocked(ZoneMaintenanceRecord.updateActive).mockResolvedValue(null);

      await expect(service.disableZone(ZONE_ID)).rejects.toBeInstanceOf(NotFoundException);
      await expect(service.updateZone(ZONE_ID, { reason: 'x' })).rejects.toBeInstanceOf(NotFoundException);
      expect(logger.log).not.toHaveBeenCalled();
    });

    it('updates the open window and logs the actor', async () => {
      const result = await service.updateZone(ZONE_ID, { message: 'New note' });

      expect(ZoneMaintenanceRecord.updateActive).toHaveBeenCalledWith(ZONE_ID, {
        reason: undefined,
        expectedEndAt: undefined,
        message: 'New note',
      });
      expect(result.active).toMatchObject({ zoneId: ZONE_ID });
      expect(logger.log).toHaveBeenCalledWith(
        `Zone ${ZONE_ID} maintenance updated | actor=staff@hydra.test (${ACTOR_ID})`,
      );
    });

    it('reads the status and the history', async () => {
      await expect(service.getZoneStatus(ZONE_ID)).resolves.toMatchObject({ active: { zoneId: ZONE_ID } });
      await expect(service.listZoneHistory(ZONE_ID)).resolves.toMatchObject({ records: [{ zoneId: ZONE_ID }] });
    });
  });
});
