// A soft deleted VLAN group must not block its name: a live group can take it in the same zone.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaClient, type PrismaClient } from '../index.js';

const connectionString = process.env.DATABASE_URL;

describe.skipIf(!connectionString)('VLAN group soft delete', () => {
  let prisma: PrismaClient;
  const groupIds: string[] = [];
  const orgIds: string[] = [];

  beforeAll(() => {
    prisma = createPrismaClient({ connectionString: connectionString! });
  });

  afterAll(async () => {
    await prisma.vlanGroup.deleteMany({ where: { id: { in: groupIds } } });
    await prisma.zone.deleteMany({ where: { organizationId: { in: orgIds } } });
    await prisma.organization.deleteMany({ where: { id: { in: orgIds } } });
    await prisma.$disconnect();
  });

  // VlanGroup has no name constraint today; this fails if one is added that also covers soft deleted groups.
  it('lets a live VLAN group take the name of a soft deleted one in the same zone', async () => {
    const name = `soft-group-${randomUUID()}`;
    const org = await prisma.organization.create({ data: { name, tenantType: 'DemandCustomer' } });
    orgIds.push(org.id);
    const zone = await prisma.zone.create({ data: { name, organizationId: org.id } });
    const first = await prisma.vlanGroup.create({ data: { name, zoneId: zone.id, deletedAt: new Date() } });
    groupIds.push(first.id);
    const second = await prisma.vlanGroup.create({ data: { name, zoneId: zone.id } });
    groupIds.push(second.id);

    expect(second.deletedAt).toBeNull();
    expect(await prisma.vlanGroup.count({ where: { name, zoneId: zone.id } })).toBe(2);
  });
});
