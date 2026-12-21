// Proves on Postgres that deleting a rack soft deletes it with its assignments, keeps its tag rows and frees its name.
// Needs DATABASE_URL.
import { ConflictException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry, type ActiveRecordContext } from '@repo/active-record';
import { createPrismaClient, TagObjectType, type PrismaClient } from '@repo/database';
import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RackAssignmentRecord } from '../../rack-assignment/rack-assignment.record';
import { RackRecord } from '../rack.record';

describe('hub rack soft delete (integration, live DB)', () => {
  let prisma: PrismaClient;
  let orgId: string;
  let zoneId: string;
  let ctx: ActiveRecordContext | undefined;

  const newRack = (name: string) => prisma.rack.create({ data: { name, zoneId, organizationId: orgId, heightU: 42 } });
  const newDevice = () => prisma.device.create({ data: { name: `d-${randomUUID()}`, zoneId, supplierId: orgId } });

  beforeAll(async () => {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error('DATABASE_URL is required for the rack soft delete integration test');
    prisma = createPrismaClient({ connectionString });
    ActiveRecordRegistry.configureForTest(prisma, () => ctx);
    orgId = (
      await prisma.organization.create({ data: { name: `it-rack-sd-${randomUUID()}`, tenantType: 'SupplyCustomer' } })
    ).id;
    zoneId = (await prisma.zone.create({ data: { name: `z-${randomUUID().slice(0, 8)}`, organizationId: orgId } })).id;
    ctx = {
      organizationId: orgId,
      permissions: new Set(['dcim:read', 'dcim:create', 'dcim:update', 'dcim:delete']),
    };
  });

  afterAll(async () => {
    await prisma.tagAssignment.deleteMany({ where: { tag: { organizationId: orgId } } });
    await prisma.tag.deleteMany({ where: { organizationId: orgId } });
    await prisma.deviceRackAssignment.deleteMany({ where: { rack: { zoneId } } });
    await prisma.rack.deleteMany({ where: { zoneId } });
    await prisma.device.deleteMany({ where: { zoneId } });
    await prisma.zone.delete({ where: { id: zoneId } });
    await prisma.organization.delete({ where: { id: orgId } });
    await prisma.$disconnect();
  });

  it('refuses while a live device is racked, then soft deletes the rack, its assignments and nothing else', async () => {
    const name = `r-${randomUUID()}`;
    const rack = await newRack(name);
    const live = await newDevice();
    const decommissioned = await newDevice();
    await prisma.deviceRackAssignment.createMany({
      data: [
        { deviceId: live.id, rackId: rack.id, position: 3, face: 'FRONT', heightU: 1 },
        { deviceId: decommissioned.id, rackId: rack.id, position: 5, face: 'FRONT', heightU: 1 },
      ],
    });
    await prisma.device.update({ where: { id: decommissioned.id }, data: { deletedAt: new Date() } });
    const tag = await prisma.tag.create({ data: { name: `t-${randomUUID()}`, organizationId: orgId } });
    await prisma.tagAssignment.create({ data: { tagId: tag.id, objectType: TagObjectType.RACK, objectId: rack.id } });

    await expect(RackRecord.deleteById(rack.id)).rejects.toBeInstanceOf(ConflictException);
    expect((await prisma.rack.findUniqueOrThrow({ where: { id: rack.id } })).deletedAt).toBeNull();

    await prisma.deviceRackAssignment.update({ where: { deviceId: live.id }, data: { deletedAt: new Date() } });
    await RackRecord.deleteById(rack.id);

    const deleted = await prisma.rack.findUniqueOrThrow({ where: { id: rack.id } });
    expect(deleted.deletedAt).toBeInstanceOf(Date);
    const assignments = await prisma.deviceRackAssignment.findMany({ where: { rackId: rack.id } });
    expect(assignments).toHaveLength(2);
    expect(assignments.every((a) => a.deletedAt !== null)).toBe(true);
    expect(await prisma.tagAssignment.count({ where: { objectType: TagObjectType.RACK, objectId: rack.id } })).toBe(1);
    await expect(RackRecord.findByIdOrThrow(rack.id)).rejects.toBeInstanceOf(NotFoundException);
    expect((await RackRecord.listByZone(zoneId)).map((r) => r.data.id)).not.toContain(rack.id);

    const reused = await RackRecord.create({ name, zoneId });
    expect(reused.data.id).not.toBe(rack.id);
  });

  it('keeps the assignment id when a device is unracked and racked again, and hides the soft-deleted row meanwhile', async () => {
    const rack = await newRack(`r-${randomUUID()}`);
    const device = await newDevice();

    const first = await RackAssignmentRecord.assign({ rackId: rack.id, deviceId: device.id, position: 7, heightU: 1 });
    await RackAssignmentRecord.deleteById(first.data.id);

    const row = await prisma.deviceRackAssignment.findUniqueOrThrow({ where: { deviceId: device.id } });
    expect(row.deletedAt).toBeInstanceOf(Date);
    await expect(RackAssignmentRecord.findByIdOrThrow(first.data.id)).rejects.toBeInstanceOf(NotFoundException);
    const unracked = await prisma.device.count({
      where: { id: device.id, NOT: { rackAssignment: { is: { deletedAt: null } } } },
    });
    expect(unracked).toBe(1);

    const again = await RackAssignmentRecord.assign({ rackId: rack.id, deviceId: device.id, position: 9, heightU: 1 });

    expect(again.data.id).toBe(first.data.id);
    expect(again.data.position).toBe(9);
    expect(
      (await prisma.deviceRackAssignment.findUniqueOrThrow({ where: { deviceId: device.id } })).deletedAt,
    ).toBeNull();
  });
});
