// Proves the rule list and get-by-id reads: pagination, each filter pill, search and the caller-org pin
// through the parent prefix list, against a mocked Prisma delegate.
import { NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrefixListRuleRecord } from '../prefix-list-rule.record';

const orgId = 'org-1';
const tenantPin = { prefixList: { organizationId: orgId } };

const row = {
  id: 'plr-1',
  action: 'PERMIT',
  prefix: '10.0.0.0/8',
  ge: 24,
  le: 32,
  sequence: 10,
  prefixListId: 'pl-1',
  prefixList: { id: 'pl-1', name: 'customer-prefixes' },
  createdAt: new Date('2026-12-01T00:00:00Z'),
  updatedAt: new Date('2026-12-01T00:00:00Z'),
};

describe('PrefixListRuleRecord list reads', () => {
  const delegate = { findMany: vi.fn(), findFirst: vi.fn(), count: vi.fn() };

  beforeEach(() => {
    vi.resetAllMocks();
    ActiveRecordRegistry.configureForTest({ prefixListRule: delegate }, () => ({
      organizationId: orgId,
      permissions: new Set(['network:read']),
    }));
    delegate.findMany.mockResolvedValue([row]);
    delegate.count.mockResolvedValue(1);
  });

  afterEach(() => vi.resetAllMocks());

  const whereOf = () => delegate.findMany.mock.calls[0][0].where;

  it('pins the list to the caller org prefix lists, orders by list then sequence and returns each list', async () => {
    const result = await PrefixListRuleRecord.listPaginated({ page: 1 });

    expect(delegate.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: tenantPin,
        orderBy: [{ prefixList: { name: 'asc' } }, { sequence: 'asc' }, { id: 'asc' }],
        skip: 0,
        take: 50,
      }),
    );
    expect(delegate.count).toHaveBeenCalledWith({ where: tenantPin });
    expect(result.data[0].prefixList).toEqual({ id: 'pl-1', name: 'customer-prefixes' });
    expect(result.data[0].action).toBe('permit');
    expect(result.meta).toEqual({ page: 1, pageSize: 50, totalItems: 1, totalPages: 1 });
  });

  it('pages with skip and take', async () => {
    delegate.count.mockResolvedValue(25);

    const result = await PrefixListRuleRecord.listPaginated({ page: 2, pageSize: 10 });

    expect(delegate.findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 10, take: 10 }));
    expect(result.meta).toEqual({ page: 2, pageSize: 10, totalItems: 25, totalPages: 3 });
  });

  it.each([
    ['prefixList:eq:customer-prefixes', { prefixList: { name: { equals: 'customer-prefixes', mode: 'insensitive' } } }],
    ['action:eq:deny', { action: { equals: 'deny', mode: 'insensitive' } }],
  ])('narrows by the %s pill inside the tenant pin', async (filters, condition) => {
    await PrefixListRuleRecord.listPaginated({ page: 1, filters });

    expect(whereOf()).toEqual({ ...tenantPin, AND: [condition] });
  });

  it('searches the prefix', async () => {
    await PrefixListRuleRecord.listPaginated({ page: 1, search: '10.0' });

    expect(whereOf()).toEqual({
      ...tenantPin,
      AND: [{ OR: [{ prefix: { contains: '10.0', mode: 'insensitive' } }] }],
    });
  });

  it('refuses a caller without network:read', async () => {
    ActiveRecordRegistry.configureForTest({ prefixListRule: delegate }, () => ({
      organizationId: orgId,
      permissions: new Set(),
    }));

    await expect(PrefixListRuleRecord.listPaginated({ page: 1 })).rejects.toThrow();
    expect(delegate.findMany).not.toHaveBeenCalled();
  });

  it('gets one rule with its prefix list through the tenant pin', async () => {
    delegate.findFirst.mockResolvedValue(row);

    const result = await PrefixListRuleRecord.findWithListOrThrow('plr-1');

    expect(delegate.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'plr-1', ...tenantPin } }));
    expect(result.prefixList.name).toBe('customer-prefixes');
  });

  it('answers 404 for a rule of another org prefix list', async () => {
    delegate.findFirst.mockResolvedValue(null);

    await expect(PrefixListRuleRecord.findWithListOrThrow('foreign')).rejects.toThrow(NotFoundException);
  });
});
