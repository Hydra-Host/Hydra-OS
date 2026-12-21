// Proves the owned-organization cap against a live DB: which memberships count, and that concurrent creates cannot overshoot it.
// Real repositories and Prisma; event bus, context and logger are stubs.
import { ConflictException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import { createPrismaClientOptions, OrganizationMembershipRole, TenantType } from '@repo/database';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { SingleSupplyTenancyPolicy } from 'src/common/authz/supply-tenancy-policy';
import { PrismaClient } from 'src/prisma/prisma.client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { OrganizationMembershipsRepository } from '../members/organization-members.repository';
import { OrganizationsRepository } from '../organizations.repository';
import { MAX_OWNED_ORGANIZATIONS, OrganizationsService } from '../organizations.service';

const connectionString = process.env.DATABASE_URL;
const PREFIX = `org-cap-${randomUUID().slice(0, 8)}`;

describe.skipIf(!connectionString)('owned-organization cap (integration, live DB)', () => {
  let prisma: PrismaClient;
  let locker: Client;
  let service: OrganizationsService;
  let memberships: OrganizationMembershipsRepository;
  let ownerRoleId: string;
  let memberRoleId: string;
  const userIds: string[] = [];

  async function makeUser() {
    const user = await prisma.user.create({ data: { email: `${PREFIX}-${randomUUID()}@example.com`, name: 'Cap' } });
    userIds.push(user.id);
    return user.id;
  }

  async function seedOrganizations(
    userId: string,
    count: number,
    opts: { role?: OrganizationMembershipRole; deleted?: boolean } = {},
  ) {
    const role = opts.role ?? OrganizationMembershipRole.Owner;
    for (let i = 0; i < count; i++) {
      const organization = await prisma.organization.create({
        data: {
          name: `${PREFIX}-seed-${randomUUID()}`,
          tenantType: TenantType.DemandCustomer,
          deletedAt: opts.deleted ? new Date() : null,
        },
      });
      await prisma.member.create({
        data: {
          organizationId: organization.id,
          userId,
          role,
          assignedRoleId: role === OrganizationMembershipRole.Owner ? ownerRoleId : memberRoleId,
        },
      });
    }
  }

  const create = (userId: string) =>
    service.create({ name: `${PREFIX}-new-${randomUUID()}`, type: 'DemandCustomer' }, userId);

  const owned = (userId: string) => memberships.countLiveOwnedOrganizations(userId, ownerRoleId);

  async function waitForBlockedBackends(blockerPid: number, count: number) {
    for (let waited = 0; waited < 3_000; waited += 50) {
      const { rows } = await locker.query<{ blocked: number }>(
        'SELECT count(*)::int AS blocked FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))',
        [blockerPid],
      );
      if ((rows[0]?.blocked ?? 0) >= count) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`fewer than ${count} backends waited on ${blockerPid} within 3s`);
  }

  beforeAll(async () => {
    prisma = new PrismaClient(createPrismaClientOptions({ connectionString: connectionString! }));
    ActiveRecordRegistry.configureForTest(prisma, null);
    locker = new Client({ connectionString });
    await locker.connect();

    memberships = new OrganizationMembershipsRepository(prisma);
    ownerRoleId = await memberships.requireSystemRoleId(OrganizationMembershipRole.Owner);
    memberRoleId = await memberships.requireSystemRoleId(OrganizationMembershipRole.Member);
    service = new OrganizationsService(
      new OrganizationsRepository(prisma, new SingleSupplyTenancyPolicy()),
      memberships,
      { emit: vi.fn() } as never,
      {} as never,
      null as never,
      { getAllowedOrgTypes: () => [TenantType.DemandCustomer] } as never,
      {} as never,
      {} as never,
      prisma,
      {} as never,
      { log: vi.fn(), warn: vi.fn() } as never,
    );
  }, 60_000);

  afterAll(async () => {
    const orgIds = (
      await prisma.organization.findMany({ where: { name: { startsWith: PREFIX } }, select: { id: true } })
    ).map((o) => o.id);
    await prisma.deploymentProject.deleteMany({ where: { organizationId: { in: orgIds } } });
    await prisma.member.deleteMany({ where: { organizationId: { in: orgIds } } });
    await prisma.organization.deleteMany({ where: { id: { in: orgIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await locker.end();
    await prisma.$disconnect();
  }, 60_000);

  it('refuses the create past the cap and writes no organization', async () => {
    const userId = await makeUser();
    await seedOrganizations(userId, MAX_OWNED_ORGANIZATIONS);

    await expect(create(userId)).rejects.toBeInstanceOf(ConflictException);
    expect(await owned(userId)).toBe(MAX_OWNED_ORGANIZATIONS);
  });

  it('does not count organizations the user only belongs to as a non-Owner', async () => {
    const userId = await makeUser();
    await seedOrganizations(userId, MAX_OWNED_ORGANIZATIONS, { role: OrganizationMembershipRole.Member });

    await expect(create(userId)).resolves.toMatchObject({ tenantType: TenantType.DemandCustomer });
    expect(await owned(userId)).toBe(1);
  });

  it('does not count deleted organizations the user owned', async () => {
    const userId = await makeUser();
    await seedOrganizations(userId, MAX_OWNED_ORGANIZATIONS, { deleted: true });

    await expect(create(userId)).resolves.toMatchObject({ tenantType: TenantType.DemandCustomer });
    expect(await owned(userId)).toBe(1);
  });

  it('lets only one of two concurrent creates through at one below the cap', async () => {
    const userId = await makeUser();
    await seedOrganizations(userId, MAX_OWNED_ORGANIZATIONS - 1);
    const lockKey = `org_create:${userId}`;
    await locker.query('SELECT pg_advisory_lock(hashtext($1))', [lockKey]);
    const { rows } = await locker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    const attempts = Promise.allSettled([create(userId), create(userId)]);
    try {
      await waitForBlockedBackends(rows[0]!.pid, 2);
    } finally {
      await locker.query('SELECT pg_advisory_unlock(hashtext($1))', [lockKey]);
    }

    const results = await attempts;

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const refused = results.flatMap((r) => (r.status === 'rejected' ? [r.reason] : []));
    expect(refused).toHaveLength(1);
    expect(refused[0]).toBeInstanceOf(ConflictException);
    expect(await owned(userId)).toBe(MAX_OWNED_ORGANIZATIONS);
  });
});
