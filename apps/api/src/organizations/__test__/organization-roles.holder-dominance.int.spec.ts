// Proves against a live DB that removing permissions from a role other active members hold needs strict dominance.
// Real RbacService and Prisma, calling the role update directly with an actor that equals the role.
import { RbacService } from '@repo/auth/rbac';
import { createPrismaClientOptions, OrganizationMembershipRole, TenantType } from '@repo/database';
import { randomUUID } from 'node:crypto';
import { MAIN_APP_PERMISSIONS } from 'src/permissions/permissions.constants';
import { seedPermissionRows } from 'src/permissions/__test__/seed-permission-rows';
import { PrismaClient } from 'src/prisma/prisma.client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const connectionString = process.env.DATABASE_URL;
const PREFIX = `role-holder-${randomUUID().slice(0, 8)}`;
const FORBIDDEN = 'Cannot remove permissions from a role that other members hold unless you strictly dominate the role';

describe.skipIf(!connectionString)('role permission removal needs dominance over other holders (integration)', () => {
  let prisma: PrismaClient;
  let rbac: RbacService;
  let permissionId: string;
  let organizationId: string;
  let roleId: string;
  let actorUserId: string;
  const organizationIds: string[] = [];
  const userIds: string[] = [];

  const makeUser = async () => {
    const user = await prisma.user.create({ data: { email: `${PREFIX}-${randomUUID()}@example.com` } });
    userIds.push(user.id);
    return user.id;
  };

  const makeHolder = async (userId: string, deletedAt: Date | null = null) =>
    prisma.member.create({
      data: {
        userId,
        organizationId,
        role: OrganizationMembershipRole.Member,
        assignedRoleId: roleId,
        deletedAt,
      },
    });

  const removeAll = () =>
    rbac.updateRolePermissionsAndMetadata(
      roleId,
      organizationId,
      { permissions: [] },
      { userId: actorUserId, permissions: new Set(['device:read']) },
    );

  const permissionRows = () => prisma.rolePermission.count({ where: { roleId } });

  beforeAll(async () => {
    prisma = new PrismaClient(createPrismaClientOptions({ connectionString }));
    rbac = new RbacService(prisma, { permissions: MAIN_APP_PERMISSIONS, systemRoles: [] });
    const [permission] = await seedPermissionRows(prisma, [
      { resource: 'device', action: 'read', description: 'View devices' },
    ]);
    permissionId = permission!.id;
  }, 60_000);

  beforeEach(async () => {
    const organization = await prisma.organization.create({
      data: { name: `${PREFIX}-${randomUUID()}`, tenantType: TenantType.DemandCustomer },
    });
    organizationId = organization.id;
    organizationIds.push(organizationId);
    const role = await prisma.organizationMemberRole.create({
      data: {
        name: `Holders ${randomUUID().slice(0, 8)}`,
        slug: `holders-${randomUUID().slice(0, 8)}`,
        isSystem: false,
        organizationId,
        rolePermissions: { create: [{ permissionId }] },
      },
    });
    roleId = role.id;
    actorUserId = await makeUser();
    await makeHolder(actorUserId);
  });

  afterAll(async () => {
    await prisma.member.deleteMany({ where: { organizationId: { in: organizationIds } } });
    await prisma.rolePermission.deleteMany({ where: { role: { organizationId: { in: organizationIds } } } });
    await prisma.organizationMemberRole.deleteMany({ where: { organizationId: { in: organizationIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.organization.deleteMany({ where: { id: { in: organizationIds } } });
    await prisma.$disconnect();
  });

  it('applies the removal when the actor is the only active holder', async () => {
    await expect(removeAll()).resolves.toBeDefined();

    expect(await permissionRows()).toBe(0);
  });

  it('refuses the removal when another active member holds the role', async () => {
    await makeHolder(await makeUser());

    await expect(removeAll()).rejects.toThrow(FORBIDDEN);
    expect(await permissionRows()).toBe(1);
  });

  it('applies the removal when the other holder is deleted', async () => {
    await makeHolder(await makeUser(), new Date());

    await expect(removeAll()).resolves.toBeDefined();

    expect(await permissionRows()).toBe(0);
  });
});
