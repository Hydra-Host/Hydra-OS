// Proves against a live DB that a member removal waits for the owner lock and that overlapping default-organization writes leave one default.
// Real repositories, RbacService and Prisma; context, event log, event bus and logger are stubs.
import { ForbiddenException } from '@nestjs/common';
import { ownerManagementLockKey, RbacService, rolePermissionKeys } from '@repo/auth/rbac';
import { createPrismaClientOptions, OrganizationMembershipRole, TenantType } from '@repo/database';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { OrganizationSsoRepository } from 'src/organizations/sso/organization-sso.repository';
import { seedPermissionRows } from 'src/permissions/__test__/seed-permission-rows';
import { MAIN_APP_PERMISSIONS, MAIN_APP_SYSTEM_ROLES } from 'src/permissions/permissions.constants';
import { PrismaClient } from 'src/prisma/prisma.client';
import { seedPermissions } from 'src/scripts/rbac/permissions';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { OrganizationMembershipsRepository } from '../organization-members.repository';
import { OrganizationMembershipsService } from '../organization-members.service';

const connectionString = process.env.DATABASE_URL;
const PREFIX = `member-race-${randomUUID().slice(0, 8)}`;

describe.skipIf(!connectionString)('member concurrent writes (integration, live DB)', () => {
  let prisma: PrismaClient;
  let locker: Client;
  let memberships: OrganizationMembershipsRepository;
  let rbac: RbacService;
  let ownerRoleId: string;
  let memberRoleId: string;
  const userIds: string[] = [];
  const organizationIds: string[] = [];

  async function makeUser() {
    const user = await prisma.user.create({ data: { email: `${PREFIX}-${randomUUID()}@example.com`, name: 'Race' } });
    userIds.push(user.id);
    return user;
  }

  async function makeOrganization() {
    const organization = await prisma.organization.create({
      data: { name: `${PREFIX}-${randomUUID()}`, tenantType: TenantType.DemandCustomer },
    });
    organizationIds.push(organization.id);
    return organization.id;
  }

  function serviceFor(organizationId: string, userId: string, permissions: ReadonlySet<string>) {
    const context = {
      organizationId,
      userId,
      email: 'actor@example.com',
      requestId: null,
      permissions,
      requirePermission: vi.fn(),
      pushIntent: vi.fn(),
      finalizeIntents: vi.fn(),
      actorFields: () => ({ actorType: 'UI', actorId: userId, actorLabel: null, apiKeyId: null, apiKeyLabel: null }),
      requestFields: () => ({ method: null, path: null, ipAddress: null, userAgent: null }),
      buildAuditPayload: () => ({ triggeredBy: userId, triggeredByEmail: 'actor@example.com' }),
    };
    return new OrganizationMembershipsService(
      memberships,
      context as never,
      rbac,
      { emit: vi.fn() } as never,
      { recordInTransaction: vi.fn() } as never,
      prisma,
      new OrganizationSsoRepository(prisma),
      { log: vi.fn() } as never,
    );
  }

  async function waitForBlockedBackends(blockerPid: number) {
    for (let waited = 0; waited < 3_000; waited += 50) {
      const { rows } = await locker.query<{ blocked: number }>(
        'SELECT count(*)::int AS blocked FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))',
        [blockerPid],
      );
      if ((rows[0]?.blocked ?? 0) >= 1) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`no backend waited on ${blockerPid} within 3s`);
  }

  beforeAll(async () => {
    prisma = new PrismaClient(createPrismaClientOptions({ connectionString: connectionString! }));
    locker = new Client({ connectionString });
    await locker.connect();
    await seedPermissionRows(prisma, MAIN_APP_PERMISSIONS);
    await seedPermissions(prisma);
    memberships = new OrganizationMembershipsRepository(prisma);
    rbac = new RbacService(prisma, { permissions: MAIN_APP_PERMISSIONS, systemRoles: MAIN_APP_SYSTEM_ROLES });
    ownerRoleId = await memberships.requireSystemRoleId(OrganizationMembershipRole.Owner);
    memberRoleId = await memberships.requireSystemRoleId(OrganizationMembershipRole.Member);
  }, 60_000);

  afterAll(async () => {
    await prisma.member.deleteMany({ where: { organizationId: { in: organizationIds } } });
    await prisma.organization.deleteMany({ where: { id: { in: organizationIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await locker.end();
    await prisma.$disconnect();
  }, 60_000);

  it('refuses to remove a member who became an owner while the removal waited for the owner lock', async () => {
    const organizationId = await makeOrganization();
    const owner = await makeUser();
    const target = await makeUser();
    await prisma.member.create({
      data: { organizationId, userId: owner.id, role: OrganizationMembershipRole.Owner, assignedRoleId: ownerRoleId },
    });
    const targetMember = await prisma.member.create({
      data: { organizationId, userId: target.id, role: OrganizationMembershipRole.Member, assignedRoleId: memberRoleId },
    });
    const ownerRole = await prisma.organizationMemberRole.findUniqueOrThrow({
      where: { id: ownerRoleId },
      include: { rolePermissions: { include: { permission: true } } },
    });
    const service = serviceFor(organizationId, owner.id, new Set(rolePermissionKeys(ownerRole)));

    const { rows } = await locker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    await locker.query('SELECT pg_advisory_lock(hashtext($1))', [ownerManagementLockKey(organizationId)]);
    const removal = service.removeOrganizationMembership(targetMember.id);
    const outcome = removal.then(
      () => null,
      (error: unknown) => error,
    );
    await waitForBlockedBackends(rows[0]!.pid);
    await prisma.member.update({ where: { id: targetMember.id }, data: { assignedRoleId: ownerRoleId } });
    await locker.query('SELECT pg_advisory_unlock(hashtext($1))', [ownerManagementLockKey(organizationId)]);

    expect(await outcome).toBeInstanceOf(ForbiddenException);
    const after = await prisma.member.findUniqueOrThrow({ where: { id: targetMember.id } });
    expect(after.deletedAt).toBeNull();
  });

  it('leaves one default organization after overlapping default changes', async () => {
    const user = await makeUser();
    const orgs = [await makeOrganization(), await makeOrganization(), await makeOrganization()];
    for (const [index, organizationId] of orgs.entries()) {
      await prisma.member.create({
        data: {
          organizationId,
          userId: user.id,
          role: OrganizationMembershipRole.Member,
          assignedRoleId: memberRoleId,
          isDefaultOrg: index === 0 ? true : null,
        },
      });
    }

    for (let round = 0; round < 10; round++) {
      await Promise.all(orgs.map((organizationId) => memberships.setDefaultOrganization(user.id, organizationId)));
      expect(await prisma.member.count({ where: { userId: user.id, isDefaultOrg: true } })).toBe(1);
    }
  });
});
