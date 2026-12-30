import { ConflictException, ForbiddenException } from '@nestjs/common';
import { TenantType } from '@repo/database';
import type { PrismaClient } from 'src/prisma/prisma.client';
import { describe, expect, it, vi } from 'vitest';
import { OrganizationsRepository } from '../organizations.repository';

const singleSupplyPolicy = { maxSupplyTenants: () => 1 };

describe('OrganizationsRepository.findMembership', () => {
  it('excludes soft-deleted memberships via deletedAt: null', async () => {
    const findFirst = vi.fn().mockResolvedValue(null);
    const prisma = { member: { findFirst } } as unknown as PrismaClient;
    const repo = new OrganizationsRepository(prisma, singleSupplyPolicy);

    await repo.findMembership('user-1', 'org-1');

    expect(findFirst).toHaveBeenCalledWith({
      where: { userId: 'user-1', organizationId: 'org-1', deletedAt: null },
    });
  });
});

describe('OrganizationsRepository.setActiveOrganizationForSession', () => {
  it('updates only the named session of the user, and only while it is unexpired', async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const prisma = { session: { updateMany } } as unknown as PrismaClient;
    const repo = new OrganizationsRepository(prisma, singleSupplyPolicy);

    await repo.setActiveOrganizationForSession('sess-a', 'user-1', 'org-2');

    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'sess-a', userId: 'user-1', expiresAt: { gt: expect.any(Date) } },
      data: { activeOrganizationId: 'org-2' },
    });
  });
});

function transactionPrisma(tx: Record<string, unknown>) {
  return { $transaction: (cb: (client: unknown) => unknown) => cb(tx) } as unknown as PrismaClient;
}

describe('OrganizationsRepository.createOrganization — single-supplier cap', () => {
  it('rejects (and does not insert) a supply org once the cap is reached', async () => {
    const create = vi.fn();
    const count = vi.fn().mockResolvedValue(1);
    const prisma = transactionPrisma({
      organization: { count, create },
      $executeRaw: vi.fn().mockResolvedValue(undefined),
      $queryRaw: vi.fn().mockResolvedValue([]),
    });
    const repo = new OrganizationsRepository(prisma, singleSupplyPolicy);

    await expect(
      repo.createOrganization({ name: 'DC', tenantType: TenantType.SupplyCustomer }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(create).not.toHaveBeenCalled();
  });

  it('inserts a supply org while under the cap, after the name check and both locks', async () => {
    const callOrder: string[] = [];
    const executeRaw = vi.fn((strings: TemplateStringsArray) => {
      callOrder.push(strings.join('?').includes('supply_tenant_create') ? 'supply-lock' : 'name-lock');
    });
    const prisma = transactionPrisma({
      organization: {
        count: vi.fn(() => {
          callOrder.push('count');
          return 0;
        }),
        create: vi.fn((args: unknown) => {
          callOrder.push('create');
          return { id: 'org-2', args };
        }),
      },
      $executeRaw: executeRaw,
      $queryRaw: vi.fn(() => {
        callOrder.push('name-check');
        return [];
      }),
    });
    const repo = new OrganizationsRepository(prisma, singleSupplyPolicy);

    const created = await repo.createOrganization({ name: 'DC', tenantType: TenantType.SupplyCustomer });

    expect(created).toEqual({ id: 'org-2', args: { data: { name: 'DC', tenantType: TenantType.SupplyCustomer } } });
    expect(callOrder).toEqual(['name-lock', 'name-check', 'supply-lock', 'count', 'create']);
  });

  it('inserts a demand org after the name check, without the supply-cap count', async () => {
    const create = vi.fn().mockResolvedValue({ id: 'org-3' });
    const count = vi.fn();
    const executeRaw = vi.fn().mockResolvedValue(undefined);
    const prisma = transactionPrisma({
      organization: { count, create },
      $executeRaw: executeRaw,
      $queryRaw: vi.fn().mockResolvedValue([]),
    });
    const repo = new OrganizationsRepository(prisma, { maxSupplyTenants: () => 0 });

    await repo.createOrganization({ name: 'Acme', tenantType: TenantType.DemandCustomer });

    expect(create).toHaveBeenCalledWith({ data: { name: 'Acme', tenantType: TenantType.DemandCustomer } });
    expect(count).not.toHaveBeenCalled();
    expect(executeRaw).toHaveBeenCalledTimes(1);
  });
});

describe('OrganizationsRepository.createOrganization — taken name', () => {
  it('rejects with a 409 and inserts nothing when a live organization already has the name', async () => {
    const create = vi.fn();
    const queryRaw = vi.fn().mockResolvedValue([{ id: 'org-existing' }]);
    const prisma = transactionPrisma({
      organization: { count: vi.fn(), create },
      $executeRaw: vi.fn().mockResolvedValue(undefined),
      $queryRaw: queryRaw,
    });
    const repo = new OrganizationsRepository(prisma, singleSupplyPolicy);

    await expect(repo.createOrganization({ name: 'Acme', tenantType: TenantType.DemandCustomer })).rejects.toThrow(
      ConflictException,
    );
    expect(create).not.toHaveBeenCalled();
    const sql = queryRaw.mock.calls[0]?.[0]?.join('?');
    expect(sql).toContain('lower(name) = lower(?)');
    expect(sql).toContain('"deletedAt" IS NULL');
    expect(queryRaw.mock.calls[0]?.[1]).toBe('Acme');
  });
});
