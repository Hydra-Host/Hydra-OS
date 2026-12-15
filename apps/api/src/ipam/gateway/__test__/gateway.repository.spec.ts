import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@repo/database';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { captureSql, type CapturedSql } from '../../__test__/sql-capture';
import { GatewayRepository } from '../gateway.repository';

const expectedInclude = {
  gatewayIp: { select: { id: true, address: true } },
  vrf: { select: { id: true, name: true } },
};

describe('GatewayRepository', () => {
  let mockPrisma: {
    gateway: {
      findMany: ReturnType<typeof vi.fn>;
      count: ReturnType<typeof vi.fn>;
      findUnique: ReturnType<typeof vi.fn>;
      create: ReturnType<typeof vi.fn>;
      update: ReturnType<typeof vi.fn>;
      delete: ReturnType<typeof vi.fn>;
    };
    prefix: { findUnique: ReturnType<typeof vi.fn>; findFirst: ReturnType<typeof vi.fn> };
    ipAddress: { findUnique: ReturnType<typeof vi.fn> };
    vrf: { findUnique: ReturnType<typeof vi.fn> };
    $queryRaw: ReturnType<typeof vi.fn>;
  };
  let repo: GatewayRepository;

  beforeEach(() => {
    mockPrisma = {
      gateway: {
        findMany: vi.fn(),
        count: vi.fn().mockResolvedValue(0),
        findUnique: vi.fn(),
        create: vi.fn(),
        update: vi.fn(),
        delete: vi.fn(),
      },
      prefix: { findUnique: vi.fn(), findFirst: vi.fn() },
      ipAddress: { findUnique: vi.fn() },
      vrf: { findUnique: vi.fn() },
      $queryRaw: vi.fn().mockResolvedValue([]),
    };
    repo = new GatewayRepository(mockPrisma as any);
  });

  it('customer scope: rejects create when parent prefix belongs to another tenant', async () => {
    mockPrisma.prefix.findUnique.mockResolvedValue(null);

    await expect(repo.create({ gatewayIpId: 'ip-1', prefixId: 'pfx-foreign' }, 'caller-org')).rejects.toThrow(
      ForbiddenException,
    );

    expect(mockPrisma.prefix.findUnique).toHaveBeenCalledWith({
      where: { id: 'pfx-foreign', organizationId: 'caller-org' },
      select: { id: true },
    });
    expect(mockPrisma.gateway.create).not.toHaveBeenCalled();
  });

  it('customer scope: creates gateway when all parent FKs belong to caller', async () => {
    mockPrisma.prefix.findUnique.mockResolvedValue({ id: 'pfx-1' });
    mockPrisma.ipAddress.findUnique.mockResolvedValue({ id: 'ip-1' });
    mockPrisma.vrf.findUnique.mockResolvedValue({ id: 'vrf-1' });
    const created = {
      id: 'gw-1',
      gatewayIpId: 'ip-1',
      prefixId: 'pfx-1',
      vrfId: 'vrf-1',
      routingPriority: 100,
      gatewayIp: { id: 'ip-1', address: '10.0.1.2/24' },
      vrf: { id: 'vrf-1', name: 'vrf-blue' },
    };
    mockPrisma.gateway.create.mockResolvedValue(created);
    mockPrisma.$queryRaw.mockResolvedValue([{ id: 'pfx-1', prefix: '10.0.1.0/24' }]);

    const result = await repo.create(
      { gatewayIpId: 'ip-1', prefixId: 'pfx-1', vrfId: 'vrf-1', routingPriority: 100 },
      'caller-org',
    );

    expect(result).toEqual({ ...created, prefix: { id: 'pfx-1', prefix: '10.0.1.0/24' } });
    expect(mockPrisma.gateway.create).toHaveBeenCalledWith({
      data: { gatewayIpId: 'ip-1', prefixId: 'pfx-1', vrfId: 'vrf-1', routingPriority: 100 },
      include: expectedInclude,
    });
  });

  it('admin scope (null): skips parent-ownership validation', async () => {
    const created = { id: 'gw-1', gatewayIpId: 'ip-1', prefixId: 'pfx-1' };
    mockPrisma.gateway.create.mockResolvedValue(created);
    mockPrisma.$queryRaw.mockResolvedValue([{ id: 'pfx-1', prefix: '10.0.1.0/24' }]);

    await repo.create({ gatewayIpId: 'ip-1', prefixId: 'pfx-1' }, null);

    expect(mockPrisma.prefix.findUnique).not.toHaveBeenCalled();
    expect(mockPrisma.gateway.create).toHaveBeenCalled();
  });

  it('customer scope: rejects update when gateway is in another tenant', async () => {
    mockPrisma.gateway.findUnique.mockResolvedValue(null);

    await expect(repo.update('gw-foreign', { gatewayIpId: 'ip-2' }, 'caller-org')).rejects.toThrow(NotFoundException);
    expect(mockPrisma.gateway.update).not.toHaveBeenCalled();
  });

  it('customer scope: rejects update that re-points gateway to another tenant prefix', async () => {
    mockPrisma.gateway.findUnique.mockResolvedValue({ id: 'gw-1', prefixId: 'pfx-1' });
    mockPrisma.prefix.findUnique.mockResolvedValue(null);

    await expect(repo.update('gw-1', { prefixId: 'pfx-foreign' }, 'caller-org')).rejects.toThrow(ForbiddenException);
    expect(mockPrisma.gateway.update).not.toHaveBeenCalled();
  });

  it('customer scope: updates allowed fields', async () => {
    mockPrisma.gateway.findUnique.mockResolvedValue({ id: 'gw-1', prefixId: 'pfx-1' });
    const updated = {
      id: 'gw-1',
      gatewayIpId: 'ip-2',
      prefixId: 'pfx-1',
      gatewayIp: { id: 'ip-2', address: '10.0.1.3/24' },
      vrf: null,
    };
    mockPrisma.gateway.update.mockResolvedValue(updated);
    mockPrisma.ipAddress.findUnique.mockResolvedValue({ id: 'ip-2' });
    mockPrisma.$queryRaw.mockResolvedValue([{ id: 'pfx-1', prefix: '10.0.1.0/24' }]);

    const result = await repo.update('gw-1', { gatewayIpId: 'ip-2' }, 'caller-org');

    expect(result).toEqual({ ...updated, prefix: { id: 'pfx-1', prefix: '10.0.1.0/24' } });
    expect(mockPrisma.gateway.update).toHaveBeenCalledWith({
      where: { id: 'gw-1' },
      data: { gatewayIpId: 'ip-2' },
      include: expectedInclude,
    });
  });

  it('maps a unique violation on create to a 409 naming the key', async () => {
    mockPrisma.gateway.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'test' }),
    );

    const attempt = repo.create({ gatewayIpId: 'ip-1', prefixId: 'pfx-1' }, null);

    await expect(attempt).rejects.toThrow(ConflictException);
    await expect(attempt).rejects.toThrow('Prefix pfx-1 already has a gateway for IP address ip-1 with no VRF');
  });

  it('maps a unique violation on update to a 409 naming the merged key', async () => {
    mockPrisma.gateway.findUnique.mockResolvedValue({
      id: 'gw-1',
      prefixId: 'pfx-1',
      gatewayIpId: 'ip-1',
      vrfId: 'vrf-1',
    });
    mockPrisma.gateway.update.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'test' }),
    );

    const attempt = repo.update('gw-1', { gatewayIpId: 'ip-2' }, null);

    await expect(attempt).rejects.toThrow(ConflictException);
    await expect(attempt).rejects.toThrow('Prefix pfx-1 already has a gateway for IP address ip-2 in VRF vrf-1');
  });

  it('customer scope: rejects delete on foreign gateway', async () => {
    mockPrisma.gateway.findUnique.mockResolvedValue(null);

    await expect(repo.delete('gw-foreign', 'caller-org')).rejects.toThrow(NotFoundException);
    expect(mockPrisma.gateway.delete).not.toHaveBeenCalled();
  });

  it('customer scope: deletes gateway', async () => {
    mockPrisma.gateway.findUnique.mockResolvedValue({ id: 'gw-1' });

    await repo.delete('gw-1', 'caller-org');

    expect(mockPrisma.gateway.delete).toHaveBeenCalledWith({ where: { id: 'gw-1' } });
  });

  it('customer findById filters via parent prefix organizationId', async () => {
    mockPrisma.gateway.findUnique.mockResolvedValue({ id: 'gw-1', prefixId: 'pfx-1' });
    mockPrisma.$queryRaw.mockResolvedValue([{ id: 'pfx-1', prefix: '10.0.1.0/24' }]);

    await repo.findById('gw-1', 'caller-org');

    expect(mockPrisma.gateway.findUnique).toHaveBeenCalledWith({
      where: { id: 'gw-1', prefix: { organizationId: 'caller-org' } },
      include: expectedInclude,
    });
  });

  it('customer list filters via parent prefix organizationId', async () => {
    mockPrisma.gateway.findMany.mockResolvedValue([]);

    await repo.list({ page: 1, prefixId: 'pfx-1' }, 'caller-org');

    expect(mockPrisma.gateway.findMany).toHaveBeenCalledWith({
      where: { prefix: { organizationId: 'caller-org' }, AND: [{ prefixId: 'pfx-1' }] },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      skip: 0,
      take: 50,
      include: expectedInclude,
    });
    expect(mockPrisma.gateway.count).toHaveBeenCalledWith({
      where: { prefix: { organizationId: 'caller-org' }, AND: [{ prefixId: 'pfx-1' }] },
    });
  });

  it('admin list (null scope) does not apply tenant filter', async () => {
    mockPrisma.gateway.findMany.mockResolvedValue([]);

    await repo.list({ page: 2, pageSize: 10, sort: 'routingPriority:asc' }, null);

    expect(mockPrisma.gateway.findMany).toHaveBeenCalledWith({
      where: {},
      orderBy: [{ routingPriority: { sort: 'asc', nulls: 'last' } }, { createdAt: 'desc' }, { id: 'asc' }],
      skip: 10,
      take: 10,
      include: expectedInclude,
    });
  });

  it('list resolves prefix summaries via a single raw query and skips it when empty', async () => {
    const rows = [
      { id: 'gw-1', prefixId: 'pfx-1', gatewayIp: { id: 'ip-1', address: '10.0.1.2/24' }, vrf: null },
      { id: 'gw-2', prefixId: 'pfx-1', gatewayIp: { id: 'ip-2', address: '10.0.1.3/24' }, vrf: null },
    ];
    mockPrisma.gateway.findMany.mockResolvedValue(rows);
    mockPrisma.gateway.count.mockResolvedValue(2);
    mockPrisma.$queryRaw.mockResolvedValue([{ id: 'pfx-1', prefix: '10.0.1.0/24' }]);

    const result = await repo.list({ page: 1 }, null);

    expect(result).toEqual({
      data: rows.map((row) => ({ ...row, prefix: { id: 'pfx-1', prefix: '10.0.1.0/24' } })),
      meta: { page: 1, pageSize: 50, totalItems: 2, totalPages: 1 },
    });
    expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(1);

    mockPrisma.$queryRaw.mockClear();
    mockPrisma.gateway.findMany.mockResolvedValue([]);
    mockPrisma.gateway.count.mockResolvedValue(0);
    await expect(repo.list({ page: 1 }, null)).resolves.toEqual({
      data: [],
      meta: { page: 1, pageSize: 50, totalItems: 0, totalPages: 0 },
    });
    expect(mockPrisma.$queryRaw).not.toHaveBeenCalled();
  });

  // Set, clear and the reads (DHCP option 3, LATERAL joins) must agree on the "primary" row.
  describe('upsertForPrefix primary-row selection', () => {
    let captured: CapturedSql[];
    let primaryRows: Array<{ id: string }>;

    beforeEach(() => {
      captured = [];
      primaryRows = [{ id: 'gw-1' }];
      mockPrisma.$queryRaw.mockImplementation((first: TemplateStringsArray, ...rest: unknown[]) => {
        const query = captureSql(first, rest);
        captured.push(query);
        // The summary query selects the cidr text; the primary-row query orders the candidates.
        return Promise.resolve(
          query.sql.includes('AS prefix') ? [{ id: 'pfx-1', prefix: '10.0.1.0/24' }] : primaryRows,
        );
      });
    });

    const primeUpdate = () => {
      mockPrisma.prefix.findFirst.mockResolvedValue({ id: 'pfx-1', vrfId: null });
      mockPrisma.gateway.findUnique.mockResolvedValue({ id: 'gw-1', prefixId: 'pfx-1' });
      mockPrisma.ipAddress.findUnique.mockResolvedValue({ id: 'ip-2' });
      mockPrisma.gateway.update.mockResolvedValue({
        id: 'gw-1',
        gatewayIpId: 'ip-2',
        prefixId: 'pfx-1',
        gatewayIp: { id: 'ip-2', address: '10.0.1.3/24' },
        vrf: null,
      });
    };

    it('upserts onto the existing primary row instead of creating a new one', async () => {
      primeUpdate();

      const result = await repo.upsertForPrefix('pfx-1', 'ip-2', 'caller-org');

      expect(result).toEqual({
        id: 'gw-1',
        gatewayIpId: 'ip-2',
        prefixId: 'pfx-1',
        gatewayIp: { id: 'ip-2', address: '10.0.1.3/24' },
        vrf: null,
        prefix: { id: 'pfx-1', prefix: '10.0.1.0/24' },
      });
      expect(mockPrisma.gateway.update).toHaveBeenCalledWith({
        where: { id: 'gw-1' },
        data: { gatewayIpId: 'ip-2', vrfId: null },
        include: expectedInclude,
      });
      expect(mockPrisma.gateway.create).not.toHaveBeenCalled();
    });

    it('creates a new row when the prefix has no primary gateway yet', async () => {
      primaryRows = [];
      mockPrisma.prefix.findFirst.mockResolvedValue({ id: 'pfx-1', vrfId: 'vrf-1' });
      mockPrisma.prefix.findUnique.mockResolvedValue({ id: 'pfx-1' });
      mockPrisma.ipAddress.findUnique.mockResolvedValue({ id: 'ip-2' });
      mockPrisma.vrf.findUnique.mockResolvedValue({ id: 'vrf-1' });
      const created = {
        id: 'gw-new',
        gatewayIpId: 'ip-2',
        prefixId: 'pfx-1',
        vrfId: 'vrf-1',
        gatewayIp: { id: 'ip-2', address: '10.0.1.3/24' },
        vrf: { id: 'vrf-1', name: 'vrf-blue' },
      };
      mockPrisma.gateway.create.mockResolvedValue(created);

      const result = await repo.upsertForPrefix('pfx-1', 'ip-2', 'caller-org');

      expect(result).toEqual({ ...created, prefix: { id: 'pfx-1', prefix: '10.0.1.0/24' } });
      expect(mockPrisma.gateway.create).toHaveBeenCalledWith({
        data: { gatewayIpId: 'ip-2', prefixId: 'pfx-1', vrfId: 'vrf-1', routingPriority: undefined },
        include: expectedInclude,
      });
      expect(mockPrisma.gateway.update).not.toHaveBeenCalled();
    });

    it('404s when the prefix is not found in scope', async () => {
      mockPrisma.prefix.findFirst.mockResolvedValue(null);

      await expect(repo.upsertForPrefix('pfx-missing', 'ip-2', 'caller-org')).rejects.toThrow(NotFoundException);
      expect(mockPrisma.$queryRaw).not.toHaveBeenCalled();
    });

    it('clear removes only the primary row and no-ops when none exists', async () => {
      mockPrisma.gateway.findUnique.mockResolvedValue({ id: 'gw-1' });
      await repo.deletePrimaryForPrefix('pfx-1', 'caller-org');
      expect(mockPrisma.gateway.delete).toHaveBeenCalledWith({ where: { id: 'gw-1' } });

      mockPrisma.gateway.delete.mockClear();
      primaryRows = [];
      await repo.deletePrimaryForPrefix('pfx-1', 'caller-org');
      expect(mockPrisma.gateway.delete).not.toHaveBeenCalled();
    });

    it('picks the primary row with the reads raw-SQL order', async () => {
      primeUpdate();

      await repo.upsertForPrefix('pfx-1', 'ip-2', 'caller-org');

      const primary = captured.find((query) => query.sql.includes('ORDER BY'));
      expect(primary?.sql).toContain('ORDER BY g."routingPriority" ASC NULLS LAST, ip.address ASC, g."createdAt" ASC');
      expect(primary?.sql).toContain('ip."deletedAt" IS NULL');
    });

    it('fences the primary selection on the caller organization only when scoped', async () => {
      primeUpdate();
      await repo.upsertForPrefix('pfx-1', 'ip-2', 'caller-org');
      const scoped = captured.find((query) => query.sql.includes('ORDER BY'));
      expect(scoped?.sql).toContain('p."organizationId"');
      expect(scoped?.values).toContain('caller-org');

      captured = [];
      await repo.upsertForPrefix('pfx-1', 'ip-2', null);
      const admin = captured.find((query) => query.sql.includes('ORDER BY'));
      expect(admin?.sql).not.toContain('p."organizationId"');
    });
  });
});
