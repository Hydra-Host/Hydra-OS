// Proves on Postgres that a tenant placement waits on the rack row lock and re-checks the rack read under it.
// Needs DATABASE_URL.
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry, type ActiveRecordContext } from '@repo/active-record';
import { createPrismaClient, type PrismaClient } from '@repo/database';
import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RackAssignmentRecord } from '../rack-assignment.record';

describe('tenant rack placement lock (integration, live DB)', () => {
  let prisma: PrismaClient;
  let orgId: string;
  let zoneId: string;
  let ctx: ActiveRecordContext | undefined;

  beforeAll(async () => {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error('DATABASE_URL is required for the rack placement lock integration test');
    prisma = createPrismaClient({ connectionString });
    ActiveRecordRegistry.configureForTest(prisma, () => ctx);
    orgId = (
      await prisma.organization.create({ data: { name: `it-rack-lock-${randomUUID()}`, tenantType: 'SupplyCustomer' } })
    ).id;
    zoneId = (await prisma.zone.create({ data: { name: `z-${randomUUID().slice(0, 8)}`, organizationId: orgId } })).id;
    ctx = { organizationId: orgId, permissions: new Set(['dcim:read', 'dcim:update']) };
  });

  afterAll(async () => {
    await prisma.deviceRackAssignment.deleteMany({ where: { rack: { zoneId } } });
    await prisma.rack.deleteMany({ where: { zoneId } });
    await prisma.device.deleteMany({ where: { zoneId } });
    await prisma.zone.delete({ where: { id: zoneId } });
    await prisma.organization.delete({ where: { id: orgId } });
    await prisma.$disconnect();
  });

  it('a tenant placement waits for a held rack lock and is rejected once the holder shrinks the rack', async () => {
    const rackId = (
      await prisma.rack.create({ data: { name: `r-${randomUUID()}`, zoneId, organizationId: orgId, heightU: 42 } })
    ).id;
    const deviceId = (await prisma.device.create({ data: { name: `d-${randomUUID()}`, zoneId, supplierId: orgId } }))
      .id;
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => (locked = resolve));
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Rack" WHERE id = ${rackId} FOR UPDATE`;
        locked();
        await released;
        await tx.rack.update({ where: { id: rackId }, data: { heightU: 20 } });
      },
      { timeout: 20_000 },
    );
    await lockTaken;

    let settled = false;
    const assign = RackAssignmentRecord.assign({ rackId, deviceId, position: 40, heightU: 1 });
    void assign.then(
      () => (settled = true),
      () => (settled = true),
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(settled).toBe(false);
    release();
    await holder;

    await expect(assign).rejects.toBeInstanceOf(BadRequestException);
    expect(await prisma.deviceRackAssignment.count({ where: { deviceId } })).toBe(0);
  });

  it('a tenant placement waiting on a rack that gets soft deleted ends 404 and leaves no live assignment', async () => {
    const rackId = (
      await prisma.rack.create({ data: { name: `r-${randomUUID()}`, zoneId, organizationId: orgId, heightU: 42 } })
    ).id;
    const deviceId = (await prisma.device.create({ data: { name: `d-${randomUUID()}`, zoneId, supplierId: orgId } }))
      .id;
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => (locked = resolve));
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Rack" WHERE id = ${rackId} FOR UPDATE`;
        locked();
        await released;
        await tx.rack.update({ where: { id: rackId }, data: { deletedAt: new Date() } });
      },
      { timeout: 20_000 },
    );
    await lockTaken;

    const assign = RackAssignmentRecord.assign({ rackId, deviceId, position: 5, heightU: 1 });
    const outcome = assign.then(
      () => 'placed',
      (error: unknown) => error,
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    release();
    await holder;

    expect(await outcome).toBeInstanceOf(NotFoundException);
    expect(await prisma.deviceRackAssignment.count({ where: { deviceId, deletedAt: null } })).toBe(0);
  });
});
