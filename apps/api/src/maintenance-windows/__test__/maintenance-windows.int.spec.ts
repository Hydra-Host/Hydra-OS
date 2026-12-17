// Proves one open window per target, and that a zone window blocks the server gate. Needs DATABASE_URL; skipped otherwise.
import { ConflictException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import { createPrismaClient, DeviceRole, DeviceStatus, type PrismaClient } from '@repo/database';
import { randomUUID } from 'node:crypto';
import { MaintenanceGateService } from 'src/lifecycle/maintenance-gate.service';
import { PrismaClient as InjectedPrismaClient } from 'src/prisma/prisma.client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DeviceMaintenanceRecord } from '../device-maintenance.record';
import { MaintenanceServerRecord } from '../maintenance-server.record';
import { ZoneMaintenanceRecord } from '../zone-maintenance.record';

const connectionString = process.env.DATABASE_URL;

describe.skipIf(!connectionString)('maintenance window records (integration, live DB)', () => {
  const orgId = randomUUID();
  const userId = randomUUID();
  const zoneId = randomUUID();
  let prisma: PrismaClient;
  let gate: MaintenanceGateService;
  let deviceId: string;
  let deletedDeviceId: string;

  const newServer = async (deletedAt: Date | null) =>
    (
      await prisma.device.create({
        data: {
          name: `it-maintenance-${randomUUID()}`,
          role: DeviceRole.Server,
          status: DeviceStatus.ACTIVE,
          zoneId,
          supplierId: orgId,
          deletedAt,
          server: { create: {} },
        },
      })
    ).id;

  beforeAll(async () => {
    prisma = createPrismaClient({ connectionString: connectionString! });
    ActiveRecordRegistry.configureForTest(prisma, null);
    gate = new MaintenanceGateService(prisma as unknown as InjectedPrismaClient);
    await prisma.organization.create({
      data: { id: orgId, name: `it-maintenance-${orgId}`, tenantType: 'SupplyCustomer' },
    });
    await prisma.user.create({ data: { id: userId, email: `it-maintenance-${userId}@example.com` } });
    await prisma.zone.create({ data: { id: zoneId, name: `it-maintenance-${zoneId}`, organizationId: orgId } });
    deviceId = await newServer(null);
    deletedDeviceId = await newServer(new Date());
  });

  afterAll(async () => {
    await prisma.deviceMaintenance.deleteMany({ where: { deviceId: { in: [deviceId, deletedDeviceId] } } });
    await prisma.zoneMaintenance.deleteMany({ where: { zoneId } });
    await prisma.device.deleteMany({ where: { zoneId } });
    await prisma.zone.deleteMany({ where: { id: zoneId } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await prisma.organization.deleteMany({ where: { id: orgId } });
    await prisma.$disconnect();
  });

  it('finds a live server and not a soft-deleted one', async () => {
    await expect(MaintenanceServerRecord.requireLiveUnscoped(deviceId)).resolves.toBeDefined();
    await expect(MaintenanceServerRecord.requireLiveUnscoped(deletedDeviceId)).rejects.toMatchObject({ status: 404 });
  });

  it('keeps one open window per server and reopens after it closes', async () => {
    await DeviceMaintenanceRecord.open(deviceId, { reason: 'RMA', userId });

    await expect(DeviceMaintenanceRecord.open(deviceId, { reason: 'again', userId })).rejects.toBeInstanceOf(
      ConflictException,
    );

    const updated = await DeviceMaintenanceRecord.updateActive(deviceId, { message: 'Replacing a DIMM' });
    expect(updated?.data.message).toBe('Replacing a DIMM');
    expect(updated?.data.reason).toBe('RMA');

    const closed = await DeviceMaintenanceRecord.closeActive(deviceId, userId);
    expect(closed?.data).toMatchObject({ disabledBy: userId });
    expect(closed?.data.disabledAt).toBeInstanceOf(Date);
    await expect(DeviceMaintenanceRecord.closeActive(deviceId, userId)).resolves.toBeNull();
    await expect(DeviceMaintenanceRecord.updateActive(deviceId, { reason: 'x' })).resolves.toBeNull();
    await expect(DeviceMaintenanceRecord.findActive(deviceId)).resolves.toBeNull();

    await DeviceMaintenanceRecord.open(deviceId, { reason: 'second', userId });
    await DeviceMaintenanceRecord.closeActive(deviceId, userId);
    const history = await DeviceMaintenanceRecord.listHistory(deviceId);
    expect(history.map((record) => record.data.reason)).toEqual(['second', 'RMA']);
  });

  it('lets only one of two racing disables close the server window', async () => {
    await DeviceMaintenanceRecord.open(deviceId, { reason: 'race', userId });

    const results = await Promise.all([
      DeviceMaintenanceRecord.closeActive(deviceId, userId),
      DeviceMaintenanceRecord.closeActive(deviceId, userId),
    ]);

    expect(results.filter((record) => record !== null)).toHaveLength(1);
    await expect(DeviceMaintenanceRecord.findActive(deviceId)).resolves.toBeNull();
  });

  it('keeps one open window per zone, even for two racing enables', async () => {
    const results = await Promise.allSettled([
      ZoneMaintenanceRecord.open(zoneId, { reason: 'Power work', userId }),
      ZoneMaintenanceRecord.open(zoneId, { reason: 'Power work', userId }),
    ]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected');
    expect(rejected?.status === 'rejected' && rejected.reason).toBeInstanceOf(ConflictException);
    await ZoneMaintenanceRecord.closeActive(zoneId, userId);
  });

  it('blocks every server of the zone while its window is open and lifts the block when it ends', async () => {
    await expect(gate.assertDeviceNotUnderMaintenance(deviceId)).resolves.toBeUndefined();

    await ZoneMaintenanceRecord.open(zoneId, { reason: 'Power work', message: 'Zone is down for power work', userId });

    await expect(gate.assertDeviceNotUnderMaintenance(deviceId)).rejects.toMatchObject({
      status: 409,
      message: 'Zone is down for power work',
    });
    await expect(DeviceMaintenanceRecord.findActive(deviceId)).resolves.toBeNull();

    await ZoneMaintenanceRecord.closeActive(zoneId, userId);
    await expect(gate.assertDeviceNotUnderMaintenance(deviceId)).resolves.toBeUndefined();
  });

  it('updates and lists the zone window', async () => {
    await ZoneMaintenanceRecord.open(zoneId, { reason: 'first', userId });
    const updated = await ZoneMaintenanceRecord.updateActive(zoneId, { reason: 'extended', expectedEndAt: null });
    expect(updated?.data.reason).toBe('extended');
    await ZoneMaintenanceRecord.closeActive(zoneId, userId);

    const history = await ZoneMaintenanceRecord.listHistory(zoneId);
    expect(history.map((record) => record.data.reason)).toContain('extended');
  });
});
