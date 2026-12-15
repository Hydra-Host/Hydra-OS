// Proves against a live DB that a custom role cannot take the name of another active role, also when the writes overlap.
// Real RbacService and Prisma, with the seeded main-app permission catalog and system roles.
import { RbacService } from '@repo/auth/rbac';
import { createPrismaClientOptions, TenantType } from '@repo/database';
import { randomUUID } from 'node:crypto';
import { seedPermissionRows } from 'src/permissions/__test__/seed-permission-rows';
import { MAIN_APP_PERMISSIONS, MAIN_APP_SYSTEM_ROLES } from 'src/permissions/permissions.constants';
import { PrismaClient } from 'src/prisma/prisma.client';
import { seedPermissions } from 'src/scripts/rbac/permissions';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const connectionString = process.env.DATABASE_URL;
const PREFIX = `role-name-${randomUUID().slice(0, 8)}`;
const ROUNDS = 10;
const ACTOR = new Set(MAIN_APP_PERMISSIONS.map((permission) => `${permission.resource}:${permission.action}`));
const GRANT = ['device:read'];

describe.skipIf(!connectionString)('custom role name uniqueness (integration, live DB)', () => {
  let prisma: PrismaClient;
  let rbac: RbacService;
  let organizationId: string;
  let systemRole: { id: string; name: string };
  const organizationIds: string[] = [];

  const create = (name: string, slug = `s-${randomUUID().slice(0, 8)}`) =>
    rbac.createCustomRole(organizationId, { name, slug, permissions: GRANT }, ACTOR);

  const activeRolesNamed = (name: string) =>
    prisma.organizationMemberRole.count({
      where: { organizationId, archivedAt: null, name: { equals: name, mode: 'insensitive' } },
    });

  beforeAll(async () => {
    prisma = new PrismaClient(createPrismaClientOptions({ connectionString }));
    await seedPermissionRows(prisma, MAIN_APP_PERMISSIONS);
    await seedPermissions(prisma);
    rbac = new RbacService(prisma, { permissions: MAIN_APP_PERMISSIONS, systemRoles: MAIN_APP_SYSTEM_ROLES });
    systemRole = await prisma.organizationMemberRole.findFirstOrThrow({
      where: { isSystem: true, organizationId: null, archivedAt: null, slug: 'member' },
      select: { id: true, name: true },
    });
  });

  beforeEach(async () => {
    const organization = await prisma.organization.create({
      data: { name: `${PREFIX}-${randomUUID()}`, tenantType: TenantType.DemandCustomer },
    });
    organizationId = organization.id;
    organizationIds.push(organizationId);
  });

  afterAll(async () => {
    await prisma.organizationMemberRole.deleteMany({ where: { organizationId: { in: organizationIds } } });
    await prisma.organization.deleteMany({ where: { id: { in: organizationIds } } });
    await prisma.$disconnect();
  });

  it('rejects a create that takes the name of a system role', async () => {
    const name = systemRole.name.toUpperCase();

    await expect(create(name)).rejects.toThrow(`Role name "${name}" is already in use`);
    expect(await prisma.organizationMemberRole.count({ where: { organizationId } })).toBe(0);
  });

  it('rejects a create and a clone that take the name of a custom role in another case', async () => {
    await create('Auditor');

    await expect(create('auditor')).rejects.toThrow('Role name "auditor" is already in use');
    await expect(
      rbac.cloneSystemRole(organizationId, systemRole.id, 'AUDITOR', `s-${randomUUID().slice(0, 8)}`, ACTOR),
    ).rejects.toThrow('Role name "AUDITOR" is already in use');
    expect(await activeRolesNamed('auditor')).toBe(1);
  });

  it('lets a new role take the name of an archived role', async () => {
    const first = await create('Auditor');
    await rbac.archiveCustomRole(first.id, organizationId, ACTOR);

    await expect(create('Auditor')).resolves.toMatchObject({ name: 'Auditor' });
  });

  it('lets one of two overlapping creates with the same name succeed', async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const name = `Overlap ${round}`;

      const results = await Promise.allSettled([create(name), create(name.toLowerCase())]);

      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect(await activeRolesNamed(name)).toBe(1);
    }
  });

  it('lets one of an overlapping create and rename to the same name succeed', async () => {
    for (let round = 0; round < ROUNDS / 2; round += 1) {
      const name = `Target ${round}`;
      const existing = await create(`Source ${round}`);

      const results = await Promise.allSettled([
        create(name),
        rbac.updateRolePermissionsAndMetadata(existing.id, organizationId, { name }, ACTOR),
      ]);

      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect(await activeRolesNamed(name)).toBe(1);
    }
  });
});
