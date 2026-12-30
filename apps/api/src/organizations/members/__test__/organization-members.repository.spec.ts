import { Test } from '@nestjs/testing';
import { OrganizationMembershipRole } from '@repo/database';
import { PrismaClient } from 'src/prisma/prisma.client';
import { describe, expect, it, vi } from 'vitest';
import { OrganizationMembershipsRepository } from '../organization-members.repository';

const assignedRoleSelect = {
  id: true,
  name: true,
  slug: true,
  isSystem: true,
  rolePermissions: {
    select: { permission: { select: { resource: true, action: true } } },
  },
};

describe('OrganizationMembershipsRepository.delete', () => {
  it('soft-deletes by setting deletedAt instead of hard-deleting the row', async () => {
    const update = vi.fn().mockResolvedValue({});
    const del = vi.fn();
    const prisma = { member: { update, delete: del } } as unknown as PrismaClient;
    const repo = new OrganizationMembershipsRepository(prisma);

    await repo.delete('mem-1');

    expect(del).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith({
      where: { id: 'mem-1' },
      data: { deletedAt: expect.any(Date) },
      include: {
        user: { select: { id: true, email: true, name: true, image: true } },
        organization: true,
        assignedRole: { select: assignedRoleSelect },
      },
    });
  });
});

describe('OrganizationMembershipsRepository.create', () => {
  it('upserts on (userId, organizationId) with the mandatory assigned role', async () => {
    const upsert = vi.fn().mockResolvedValue({});
    const prisma = { member: { upsert } } as unknown as PrismaClient;
    const repo = new OrganizationMembershipsRepository(prisma);

    await repo.create('org-1', 'user-1', OrganizationMembershipRole.Member, 'role-member');
    expect(upsert).toHaveBeenCalledWith({
      where: { userId_organizationId: { userId: 'user-1', organizationId: 'org-1' } },
      create: {
        organizationId: 'org-1',
        userId: 'user-1',
        role: OrganizationMembershipRole.Member,
        assignedRoleId: 'role-member',
      },
      update: { role: OrganizationMembershipRole.Member, assignedRoleId: 'role-member', deletedAt: null },
    });
  });

  it('fails closed when the requested system role seed is missing', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const prisma = { organizationMemberRole: { findMany } } as unknown as PrismaClient;
    const repo = new OrganizationMembershipsRepository(prisma);

    await expect(repo.requireSystemRoleId(OrganizationMembershipRole.Member)).rejects.toThrow(
      'Required active system role "member"',
    );
  });
});

describe('OrganizationMembershipsRepository.updateRole', () => {
  it('guards deletedAt: null and dual-writes assignedRoleId from the seeded system role', async () => {
    const update = vi.fn().mockResolvedValue({});
    const findMany = vi.fn().mockResolvedValue([{ id: 'role-admin' }]);
    const prisma = { member: { update }, organizationMemberRole: { findMany } } as unknown as PrismaClient;
    const repo = new OrganizationMembershipsRepository(prisma);

    await repo.updateRole('mem-1', OrganizationMembershipRole.Admin);

    expect(findMany).toHaveBeenCalledWith({
      where: { slug: 'admin', isSystem: true, organizationId: null, archivedAt: null },
      select: { id: true },
      take: 2,
    });
    expect(update).toHaveBeenCalledWith({
      where: { id: 'mem-1', deletedAt: null },
      data: { role: OrganizationMembershipRole.Admin, assignedRoleId: 'role-admin' },
      include: {
        user: { select: { id: true, email: true, name: true, image: true } },
        assignedRole: { select: assignedRoleSelect },
      },
    });
  });

  it('does not update when the system role seed is missing', async () => {
    const update = vi.fn().mockResolvedValue({});
    const findMany = vi.fn().mockResolvedValue([]);
    const prisma = { member: { update }, organizationMemberRole: { findMany } } as unknown as PrismaClient;
    const repo = new OrganizationMembershipsRepository(prisma);

    await expect(repo.updateRole('mem-1', OrganizationMembershipRole.Admin)).rejects.toThrow(
      'Required active system role "admin"',
    );
    expect(update).not.toHaveBeenCalled();
  });
});

describe('OrganizationMembershipsRepository member-list user projection', () => {
  const redactedUserFields = ['role', 'banned', 'banReason', 'banExpires', 'emailVerified'];

  it('findByOrganizationId selects only public user fields and omits role/ban/emailVerified', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const prisma = { member: { findMany } } as unknown as PrismaClient;
    const repo = new OrganizationMembershipsRepository(prisma);

    await repo.findByOrganizationId('org-1');

    expect(findMany).toHaveBeenCalledWith({
      where: { organizationId: 'org-1', deletedAt: null, user: { kind: 'Human' } },
      include: { user: { select: { id: true, email: true, name: true, image: true } } },
    });

    const userSelect = findMany.mock.calls[0][0].include.user.select;
    for (const field of redactedUserFields) {
      expect(userSelect).not.toHaveProperty(field);
    }
  });

  it('updateRole selects only public user fields and omits role/ban/emailVerified', async () => {
    const update = vi.fn().mockResolvedValue({});
    const findMany = vi.fn().mockResolvedValue([{ id: 'role-admin' }]);
    const prisma = { member: { update }, organizationMemberRole: { findMany } } as unknown as PrismaClient;
    const repo = new OrganizationMembershipsRepository(prisma);

    await repo.updateRole('mem-1', OrganizationMembershipRole.Admin);

    const userSelect = update.mock.calls[0][0].include.user.select;
    expect(userSelect).toEqual({ id: true, email: true, name: true, image: true });
    for (const field of redactedUserFields) {
      expect(userSelect).not.toHaveProperty(field);
    }
  });
});

describe('OrganizationMembershipsRepository keeps service users off people-facing reads', () => {
  async function repositoryOver(member: object) {
    const moduleRef = await Test.createTestingModule({
      providers: [OrganizationMembershipsRepository, { provide: PrismaClient, useValue: { member } }],
    }).compile();
    return moduleRef.get(OrganizationMembershipsRepository);
  }

  it('lists and counts only human members', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const count = vi.fn().mockResolvedValue(0);
    const repo = await repositoryOver({ findMany, count });

    await repo.findByOrganizationIdPaginated('org-1', { page: 1, search: 'svc' });

    const where = findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({ organizationId: 'org-1', deletedAt: null, user: { kind: 'Human' } });
    expect(count).toHaveBeenCalledWith({ where });
  });

  const lookups: Array<'findByIdAndOrganizationId' | 'findByIdAndOrganizationIdLean'> = [
    'findByIdAndOrganizationId',
    'findByIdAndOrganizationIdLean',
  ];

  it.each(lookups)('%s matches only a human membership', async (method) => {
    const findUnique = vi.fn().mockResolvedValue(null);
    const repo = await repositoryOver({ findUnique });

    await expect(repo[method]('mem-1', 'org-1')).resolves.toBeNull();

    expect(findUnique.mock.calls[0][0].where).toEqual({
      id: 'mem-1',
      organizationId: 'org-1',
      deletedAt: null,
      user: { kind: 'Human' },
    });
  });
});

describe('OrganizationMembershipsRepository owner-transfer eligibility', () => {
  it('filters before pagination and excludes the source membership', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const count = vi.fn().mockResolvedValue(0);
    const prisma = { member: { findMany, count } } as unknown as PrismaClient;
    const repo = new OrganizationMembershipsRepository(prisma);

    await repo.findByOrganizationIdPaginated('org-1', {
      ownerTransferEligible: true,
      excludeMemberId: 'source-member',
      page: 2,
      pageSize: 20,
    });

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          organizationId: 'org-1',
          deletedAt: null,
          id: { not: 'source-member' },
          assignedRole: {
            rolePermissions: {
              none: {
                permission: {
                  resource: 'organization',
                  action: 'manage-owners',
                },
              },
            },
          },
          user: {
            kind: 'Human',
            OR: [{ banned: false }, { banExpires: { lte: expect.any(Date) } }],
          },
        },
        skip: 20,
        take: 20,
      }),
    );
    expect(count).toHaveBeenCalledWith({ where: findMany.mock.calls[0][0].where });
  });

  it('matches a role pill against the assigned role name', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const count = vi.fn().mockResolvedValue(0);
    const prisma = { member: { findMany, count } } as unknown as PrismaClient;
    const repo = new OrganizationMembershipsRepository(prisma);

    await repo.findByOrganizationIdPaginated('org-1', { page: 1, filters: 'role:eq:Billing' });

    expect(findMany.mock.calls[0][0].where.AND).toEqual([
      { assignedRole: { name: { equals: 'Billing', mode: 'insensitive' } } },
    ]);
  });
});

describe('OrganizationMembershipsRepository.setDefaultOrganization', () => {
  it('returns null without clearing existing default when target membership is absent', async () => {
    const updateMany = vi.fn();
    const update = vi.fn();
    const findFirst = vi.fn().mockResolvedValue(null);
    const lock = vi.fn();
    const tx = { $executeRaw: lock, member: { findFirst, updateMany, update } };
    const prisma = { $transaction: (cb: (t: typeof tx) => unknown) => cb(tx) } as unknown as PrismaClient;
    const repo = new OrganizationMembershipsRepository(prisma);

    const result = await repo.setDefaultOrganization('user-1', 'org-1');

    expect(findFirst).toHaveBeenCalledWith({ where: { userId: 'user-1', organizationId: 'org-1', deletedAt: null } });
    expect(updateMany).not.toHaveBeenCalled();
    expect(result).toBeNull();
  });

  it('reads the previous default-org holder before clearing it, then sets the new one', async () => {
    const target = { id: 'mem-1', userId: 'user-1', organizationId: 'org-1', role: OrganizationMembershipRole.Member };
    const updated = { ...target, isDefaultOrg: true };
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const update = vi.fn().mockResolvedValue(updated);
    const findFirst = vi
      .fn()
      .mockResolvedValueOnce(target)
      .mockResolvedValueOnce({ organizationId: 'org-9' })
      .mockResolvedValueOnce(updated);
    const lock = vi.fn();
    const tx = { $executeRaw: lock, member: { findFirst, updateMany, update } };
    const prisma = { $transaction: (cb: (t: typeof tx) => unknown) => cb(tx) } as unknown as PrismaClient;
    const repo = new OrganizationMembershipsRepository(prisma);

    const result = await repo.setDefaultOrganization('user-1', 'org-1');

    expect(findFirst).toHaveBeenNthCalledWith(1, {
      where: { userId: 'user-1', organizationId: 'org-1', deletedAt: null },
    });
    expect(findFirst).toHaveBeenNthCalledWith(2, {
      where: { userId: 'user-1', isDefaultOrg: true },
      orderBy: { createdAt: 'asc' },
      select: { organizationId: true },
    });
    expect(updateMany).toHaveBeenCalledWith({
      where: { userId: 'user-1', isDefaultOrg: true },
      data: { isDefaultOrg: null },
    });
    // the previous-default read must happen before the clear, or fromOrganizationId would reflect
    // the post-switch state instead of the pre-switch one.
    expect(findFirst.mock.invocationCallOrder[1]).toBeLessThan(updateMany.mock.invocationCallOrder[0]);
    expect(lock.mock.invocationCallOrder[0]).toBeLessThan(findFirst.mock.invocationCallOrder[0]);
    expect(update).toHaveBeenCalledWith({ where: { id: 'mem-1' }, data: { isDefaultOrg: true } });
    expect(result).toEqual({ member: updated, previousOrganizationId: 'org-9', changed: true });
  });

  it('returns a null previousOrganizationId when the user had no previous default', async () => {
    const target = { id: 'mem-1', userId: 'user-1', organizationId: 'org-1', role: OrganizationMembershipRole.Member };
    const updated = { ...target, isDefaultOrg: true };
    const updateMany = vi.fn().mockResolvedValue({ count: 0 });
    const update = vi.fn().mockResolvedValue(updated);
    const findFirst = vi.fn().mockResolvedValueOnce(target).mockResolvedValueOnce(null).mockResolvedValueOnce(updated);
    const lock = vi.fn();
    const tx = { $executeRaw: lock, member: { findFirst, updateMany, update } };
    const prisma = { $transaction: (cb: (t: typeof tx) => unknown) => cb(tx) } as unknown as PrismaClient;
    const repo = new OrganizationMembershipsRepository(prisma);

    const result = await repo.setDefaultOrganization('user-1', 'org-1');

    expect(result).toEqual({ member: updated, previousOrganizationId: null, changed: true });
  });

  it('reports no change when the target is the only row holding the default', async () => {
    const target = {
      id: 'mem-1',
      userId: 'user-1',
      organizationId: 'org-1',
      role: OrganizationMembershipRole.Member,
      isDefaultOrg: true,
    };
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const update = vi.fn().mockResolvedValue(target);
    const findFirst = vi
      .fn()
      .mockResolvedValueOnce(target)
      .mockResolvedValueOnce({ organizationId: 'org-1' })
      .mockResolvedValueOnce(target);
    const tx = { $executeRaw: vi.fn(), member: { findFirst, updateMany, update } };
    const prisma = { $transaction: (cb: (t: typeof tx) => unknown) => cb(tx) } as unknown as PrismaClient;
    const repo = new OrganizationMembershipsRepository(prisma);

    const result = await repo.setDefaultOrganization('user-1', 'org-1');

    expect(result).toEqual({ member: target, previousOrganizationId: 'org-1', changed: false });
  });

  it('reports a change when the target holds the default alongside another row', async () => {
    const target = {
      id: 'mem-1',
      userId: 'user-1',
      organizationId: 'org-1',
      role: OrganizationMembershipRole.Member,
      isDefaultOrg: true,
    };
    const updateMany = vi.fn().mockResolvedValue({ count: 2 });
    const update = vi.fn().mockResolvedValue(target);
    const findFirst = vi
      .fn()
      .mockResolvedValueOnce(target)
      .mockResolvedValueOnce({ organizationId: 'org-1' })
      .mockResolvedValueOnce(target);
    const tx = { $executeRaw: vi.fn(), member: { findFirst, updateMany, update } };
    const prisma = { $transaction: (cb: (t: typeof tx) => unknown) => cb(tx) } as unknown as PrismaClient;
    const repo = new OrganizationMembershipsRepository(prisma);

    const result = await repo.setDefaultOrganization('user-1', 'org-1');

    expect(result).toEqual({ member: target, previousOrganizationId: 'org-1', changed: true });
  });

  it('runs on a supplied transaction client instead of opening its own', async () => {
    const target = { id: 'mem-1', userId: 'user-1', organizationId: 'org-1', role: OrganizationMembershipRole.Member };
    const updated = { ...target, isDefaultOrg: true };
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const update = vi.fn().mockResolvedValue(updated);
    const findFirst = vi
      .fn()
      .mockResolvedValueOnce(target)
      .mockResolvedValueOnce({ organizationId: 'org-9' })
      .mockResolvedValueOnce(updated);
    const lock = vi.fn();
    const tx = { $executeRaw: lock, member: { findFirst, updateMany, update } };
    const transaction = vi.fn();
    const prisma = { $transaction: transaction } as unknown as PrismaClient;
    const repo = new OrganizationMembershipsRepository(prisma);

    const result = await repo.setDefaultOrganization('user-1', 'org-1', tx as never);

    expect(transaction).not.toHaveBeenCalled();
    expect(findFirst).toHaveBeenCalledWith({ where: { userId: 'user-1', organizationId: 'org-1', deletedAt: null } });
    expect(result).toEqual({ member: updated, previousOrganizationId: 'org-9', changed: true });
  });
});
