import { ConflictException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import { BgpSessionStatus, Prisma } from '@repo/database';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BgpSessionRecord, bgpSessionInclude } from '../bgp-session.record';

describe('BgpSessionRecord', () => {
  const mockDelegate = {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    count: vi.fn(),
  };

  const orgId = 'org-1';

  const fullSession = {
    id: 's-1',
    name: 'upstream-cogent',
    status: BgpSessionStatus.ACTIVE,
    description: null,
    deviceId: null,
    localAsnId: null,
    remoteAsnId: null,
    localAddressId: null,
    remoteAddressId: null,
    peerGroupId: null,
    prefixListInId: null,
    prefixListOutId: null,
    circuitId: null,
    organizationId: orgId,
    device: null,
    localAsn: null,
    remoteAsn: null,
    localAddress: null,
    remoteAddress: null,
    peerGroup: null,
    prefixListIn: null,
    prefixListOut: null,
    circuit: null,
    organization: { id: orgId, name: 'Hydra Host' },
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const mockBgpPeerGroupDelegate = { findUnique: vi.fn() };
  const mockPrefixListDelegate = { findUnique: vi.fn() };
  const mockAsnDelegate = { findUnique: vi.fn() };
  const mockIpAddressDelegate = { findUnique: vi.fn() };
  const mockDeviceDelegate = { findUnique: vi.fn() };
  const mockCircuitDelegate = { findUnique: vi.fn() };

  beforeEach(() => {
    vi.resetAllMocks();
    ActiveRecordRegistry.configureForTest(
      {
        bgpSession: mockDelegate,
        bgpPeerGroup: mockBgpPeerGroupDelegate,
        prefixList: mockPrefixListDelegate,
        asn: mockAsnDelegate,
        ipAddress: mockIpAddressDelegate,
        device: mockDeviceDelegate,
        circuit: mockCircuitDelegate,
      },
      () => ({
        organizationId: orgId,
        permissions: new Set(['network:read', 'network:create', 'network:update', 'network:delete']),
      }),
    );
  });

  afterEach(() => vi.resetAllMocks());

  describe('listPaginated', () => {
    it('applies default sort + page size + scoped where to both findMany and count', async () => {
      mockDelegate.findMany.mockResolvedValue([fullSession]);
      mockDelegate.count.mockResolvedValue(1);

      const result = await BgpSessionRecord.listPaginated({});

      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { organizationId: orgId },
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
          skip: 0,
          take: 50,
        }),
      );
      expect(mockDelegate.count).toHaveBeenCalledWith({ where: { organizationId: orgId } });
      expect(result.data).toHaveLength(1);
      expect(result.data[0].data.id).toBe('s-1');
      expect(result.meta).toEqual({ page: 1, pageSize: 50, totalItems: 1, totalPages: 1 });
    });

    it('merges discrete filter params (deviceId, peerGroupId, status) into the scoped where', async () => {
      mockDelegate.findMany.mockResolvedValue([]);

      await BgpSessionRecord.listPaginated({
        deviceId: 'd-1',
        peerGroupId: 'pg-1',
        status: BgpSessionStatus.OFFLINE,
      });

      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            organizationId: orgId,
            AND: [{ deviceId: 'd-1' }, { peerGroupId: 'pg-1' }, { status: BgpSessionStatus.OFFLINE }],
          },
        }),
      );
    });

    it('includes a summary for every foreign key', async () => {
      mockDelegate.findMany.mockResolvedValue([]);

      await BgpSessionRecord.listPaginated({});

      expect(mockDelegate.findMany).toHaveBeenCalledWith(expect.objectContaining({ include: bgpSessionInclude }));
    });

    it('reads filter pills by name, ASN number and status', async () => {
      mockDelegate.findMany.mockResolvedValue([]);

      await BgpSessionRecord.listPaginated({
        filters:
          'device:contains:edge|zone:eq:ams1|remoteAsn:eq:64512|peerGroup:eq:transit|circuit:eq:CID-1|status:eq:ACTIVE',
      });

      expect(mockDelegate.findMany.mock.calls[0][0].where.AND).toEqual(
        expect.arrayContaining([
          { device: { name: { contains: 'edge', mode: 'insensitive' } } },
          { device: { zone: { name: { equals: 'ams1', mode: 'insensitive' } } } },
          { remoteAsn: { asn: 64512 } },
          { peerGroup: { name: { equals: 'transit', mode: 'insensitive' } } },
          { circuit: { cid: { equals: 'CID-1', mode: 'insensitive' } } },
          { status: 'ACTIVE' },
        ]),
      );
    });

    it('keeps sessions without a peer group when the peer group pill is negated', async () => {
      mockDelegate.findMany.mockResolvedValue([]);

      await BgpSessionRecord.listPaginated({ filters: 'peerGroup:neq:transit' });

      expect(mockDelegate.findMany.mock.calls[0][0].where.AND).toEqual([
        { NOT: { peerGroup: { name: { equals: 'transit', mode: 'insensitive' } } } },
      ]);
    });

    it('filters by zone through the device relation', async () => {
      mockDelegate.findMany.mockResolvedValue([]);

      await BgpSessionRecord.listPaginated({ zoneId: 'z-1' });

      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { organizationId: orgId, AND: [{ device: { zoneId: 'z-1' } }] } }),
      );
    });

    it('matches asnId on the local or the remote side', async () => {
      mockDelegate.findMany.mockResolvedValue([]);

      await BgpSessionRecord.listPaginated({ asnId: 'a-1' });

      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { organizationId: orgId, AND: [{ OR: [{ localAsnId: 'a-1' }, { remoteAsnId: 'a-1' }] }] },
        }),
      );
    });

    it('matches prefixListId on the inbound or the outbound side alongside other filters', async () => {
      mockDelegate.findMany.mockResolvedValue([]);

      await BgpSessionRecord.listPaginated({ prefixListId: 'pl-1', status: BgpSessionStatus.ACTIVE });

      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            organizationId: orgId,
            AND: [
              { OR: [{ prefixListInId: 'pl-1' }, { prefixListOutId: 'pl-1' }] },
              { status: BgpSessionStatus.ACTIVE },
            ],
          },
        }),
      );
    });

    it('filters by the circuit carrying the session', async () => {
      mockDelegate.findMany.mockResolvedValue([]);

      await BgpSessionRecord.listPaginated({ circuitId: 'c-1' });

      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { organizationId: orgId, AND: [{ circuitId: 'c-1' }] } }),
      );
    });

    it('translates `search` into OR across name and description with case-insensitive contains', async () => {
      mockDelegate.findMany.mockResolvedValue([]);

      await BgpSessionRecord.listPaginated({ search: 'core' });

      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            organizationId: orgId,
            AND: [
              {
                OR: [
                  { name: { contains: 'core', mode: 'insensitive' } },
                  { description: { contains: 'core', mode: 'insensitive' } },
                ],
              },
            ],
          },
        }),
      );
    });

    it('honors page + pageSize and reports the right meta', async () => {
      mockDelegate.findMany.mockResolvedValue([]);
      mockDelegate.count.mockResolvedValue(25);

      const result = await BgpSessionRecord.listPaginated({ page: 2, pageSize: 10 });

      expect(mockDelegate.findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 10, take: 10 }));
      expect(result.meta).toEqual({ page: 2, pageSize: 10, totalItems: 25, totalPages: 3 });
    });

    it('parses sort and appends the default tie-breaker', async () => {
      mockDelegate.findMany.mockResolvedValue([]);

      await BgpSessionRecord.listPaginated({ sort: 'status:desc' });

      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ orderBy: [{ status: 'desc' }, { name: 'asc' }, { id: 'asc' }] }),
      );
    });

    it('falls back to default sort when the sort param references an unknown field', async () => {
      mockDelegate.findMany.mockResolvedValue([]);

      await BgpSessionRecord.listPaginated({ sort: 'description:asc' });

      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ orderBy: [{ name: 'asc' }, { id: 'asc' }] }),
      );
    });
  });

  describe('countDistinctByPrefixListIds', () => {
    it('counts a session once per list even when it uses the list on both sides', async () => {
      mockDelegate.findMany.mockResolvedValue([
        { prefixListInId: 'pl-1', prefixListOutId: 'pl-1' },
        { prefixListInId: 'pl-1', prefixListOutId: 'pl-2' },
        { prefixListInId: null, prefixListOutId: 'pl-other' },
      ]);

      const counts = await BgpSessionRecord.countDistinctByPrefixListIds(['pl-1', 'pl-2']);

      expect(mockDelegate.findMany).toHaveBeenCalledWith({
        where: {
          organizationId: orgId,
          OR: [{ prefixListInId: { in: ['pl-1', 'pl-2'] } }, { prefixListOutId: { in: ['pl-1', 'pl-2'] } }],
        },
        select: { prefixListInId: true, prefixListOutId: true },
      });
      expect(counts.get('pl-1')).toBe(2);
      expect(counts.get('pl-2')).toBe(1);
      expect(counts.has('pl-other')).toBe(false);
    });

    it('skips the query for an empty page', async () => {
      const counts = await BgpSessionRecord.countDistinctByPrefixListIds([]);
      expect(counts.size).toBe(0);
      expect(mockDelegate.findMany).not.toHaveBeenCalled();
    });
  });

  describe('countDistinctByAsnIds', () => {
    it('counts an iBGP session once and each eBGP session for its own side', async () => {
      mockDelegate.findMany.mockResolvedValue([
        { localAsnId: 'asn-1', remoteAsnId: 'asn-1' },
        { localAsnId: 'asn-1', remoteAsnId: 'asn-2' },
      ]);

      const counts = await BgpSessionRecord.countDistinctByAsnIds(['asn-1', 'asn-2']);

      expect(mockDelegate.findMany).toHaveBeenCalledWith({
        where: {
          organizationId: orgId,
          OR: [{ localAsnId: { in: ['asn-1', 'asn-2'] } }, { remoteAsnId: { in: ['asn-1', 'asn-2'] } }],
        },
        select: { localAsnId: true, remoteAsnId: true },
      });
      expect(counts.get('asn-1')).toBe(2);
      expect(counts.get('asn-2')).toBe(1);
    });
  });

  describe('findByIdOrThrow', () => {
    it('scopes by ctx org', async () => {
      mockDelegate.findFirst.mockResolvedValue(fullSession);
      const r = await BgpSessionRecord.findByIdOrThrow('s-1');
      expect(r.data.id).toBe('s-1');
      expect(mockDelegate.findFirst).toHaveBeenCalledWith({
        where: { id: 's-1', organizationId: orgId },
        include: bgpSessionInclude,
      });
    });

    it('throws NotFoundException when not found in the caller org', async () => {
      mockDelegate.findFirst.mockResolvedValue(null);
      await expect(BgpSessionRecord.findByIdOrThrow('s-1')).rejects.toThrow(NotFoundException);
    });

    it('cross-tenant isolation: a session owned by another tenant is invisible to the caller', async () => {
      const foreignSession = { ...fullSession, organizationId: 'other-tenant' };
      mockDelegate.findFirst.mockImplementation((args: { where: { organizationId?: string } }) =>
        Promise.resolve(args.where.organizationId === 'other-tenant' ? foreignSession : null),
      );

      await expect(BgpSessionRecord.findByIdOrThrow('s-1')).rejects.toThrow(NotFoundException);
      expect(mockDelegate.findFirst).toHaveBeenCalledWith({
        where: { id: 's-1', organizationId: orgId },
        include: bgpSessionInclude,
      });
    });
  });

  describe('create', () => {
    it('stamps organizationId from ctx and defaults status to ACTIVE', async () => {
      mockDelegate.create.mockResolvedValue(fullSession);

      await BgpSessionRecord.create({ name: 'upstream-cogent' });

      expect(mockDelegate.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          name: 'upstream-cogent',
          status: BgpSessionStatus.ACTIVE,
          organizationId: orgId,
        }),
        include: bgpSessionInclude,
      });
    });

    it('passes all FK refs through when every target is reachable', async () => {
      mockBgpPeerGroupDelegate.findUnique.mockResolvedValue({ id: 'pg-1' });
      mockPrefixListDelegate.findUnique.mockResolvedValue({ id: 'pl-any' });
      mockAsnDelegate.findUnique.mockResolvedValue({ id: 'a-any' });
      mockIpAddressDelegate.findUnique.mockResolvedValue({ id: 'ip-any' });
      mockDeviceDelegate.findUnique.mockResolvedValue({ id: 'd-1' });
      mockCircuitDelegate.findUnique.mockResolvedValue({ id: 'c-1' });
      mockDelegate.create.mockResolvedValue(fullSession);

      await BgpSessionRecord.create({
        name: 'x',
        deviceId: 'd-1',
        localAsnId: 'a-1',
        remoteAsnId: 'a-2',
        localAddressId: 'ip-1',
        remoteAddressId: 'ip-2',
        peerGroupId: 'pg-1',
        prefixListInId: 'pl-in',
        prefixListOutId: 'pl-out',
        circuitId: 'c-1',
      });

      expect(mockDelegate.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          deviceId: 'd-1',
          localAsnId: 'a-1',
          remoteAsnId: 'a-2',
          localAddressId: 'ip-1',
          remoteAddressId: 'ip-2',
          peerGroupId: 'pg-1',
          prefixListInId: 'pl-in',
          prefixListOutId: 'pl-out',
          circuitId: 'c-1',
        }),
        include: bgpSessionInclude,
      });
      expect(mockDeviceDelegate.findUnique).toHaveBeenCalledWith({
        where: { id: 'd-1', supplierId: orgId, deletedAt: null },
        select: { id: true },
      });
    });

    it('rejects a deviceId the caller does not supply', async () => {
      mockDeviceDelegate.findUnique.mockResolvedValue(null);
      await expect(BgpSessionRecord.create({ name: 'x', deviceId: 'foreign-device' })).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(mockDelegate.create).not.toHaveBeenCalled();
    });

    it('rejects cross-tenant peerGroupId (strict same-org reachability)', async () => {
      mockBgpPeerGroupDelegate.findUnique.mockResolvedValue(null);
      await expect(BgpSessionRecord.create({ name: 'x', peerGroupId: 'other-tenant-pg' })).rejects.toThrow(
        NotFoundException,
      );
      expect(mockBgpPeerGroupDelegate.findUnique).toHaveBeenCalledWith({
        where: { id: 'other-tenant-pg', organizationId: orgId },
        select: { id: true },
      });
      expect(mockDelegate.create).not.toHaveBeenCalled();
    });

    it('rejects cross-tenant prefixListInId / prefixListOutId / ASN ids', async () => {
      mockPrefixListDelegate.findUnique.mockResolvedValue(null);
      await expect(BgpSessionRecord.create({ name: 'x', prefixListInId: 'other-tenant-pl' })).rejects.toThrow(
        NotFoundException,
      );

      mockPrefixListDelegate.findUnique.mockResolvedValue(null);
      await expect(BgpSessionRecord.create({ name: 'x', prefixListOutId: 'other-tenant-pl' })).rejects.toThrow(
        NotFoundException,
      );

      mockAsnDelegate.findUnique.mockResolvedValue(null);
      await expect(BgpSessionRecord.create({ name: 'x', localAsnId: 'other-tenant-asn' })).rejects.toThrow(
        NotFoundException,
      );

      expect(mockDelegate.create).not.toHaveBeenCalled();
    });

    it('rejects cross-tenant IP address ids (strict same-org)', async () => {
      mockIpAddressDelegate.findUnique.mockResolvedValue(null);
      await expect(BgpSessionRecord.create({ name: 'x', localAddressId: 'other-tenant-ip' })).rejects.toThrow(
        NotFoundException,
      );

      expect(mockIpAddressDelegate.findUnique).toHaveBeenCalledWith({
        where: { id: 'other-tenant-ip', organizationId: orgId },
        select: { id: true },
      });
      expect(mockDelegate.create).not.toHaveBeenCalled();
    });

    it('rejects a circuit outside the caller org', async () => {
      mockCircuitDelegate.findUnique.mockResolvedValue(null);
      await expect(BgpSessionRecord.create({ name: 'x', circuitId: 'other-tenant-circuit' })).rejects.toThrow(
        NotFoundException,
      );

      expect(mockCircuitDelegate.findUnique).toHaveBeenCalledWith({
        where: { id: 'other-tenant-circuit', organizationId: orgId },
        select: { id: true },
      });
      expect(mockDelegate.create).not.toHaveBeenCalled();
    });

    it('rejects a null-org (platform) parent on the tenant write path', async () => {
      mockBgpPeerGroupDelegate.findUnique.mockImplementation((args: { where: { organizationId?: unknown } }) =>
        Promise.resolve(args.where.organizationId === null ? { id: 'platform-pg' } : null),
      );

      await expect(BgpSessionRecord.create({ name: 'x', peerGroupId: 'platform-pg' })).rejects.toThrow(
        NotFoundException,
      );

      expect(mockBgpPeerGroupDelegate.findUnique).toHaveBeenCalledWith({
        where: { id: 'platform-pg', organizationId: orgId },
        select: { id: true },
      });
      expect(mockDelegate.create).not.toHaveBeenCalled();
    });
  });

  describe('updateById', () => {
    it('updates within the scoped org', async () => {
      mockDelegate.findFirst.mockResolvedValue(fullSession);
      mockDelegate.update.mockResolvedValue({ ...fullSession, status: BgpSessionStatus.OFFLINE });

      const r = await BgpSessionRecord.updateById('s-1', { status: BgpSessionStatus.OFFLINE });
      expect(r.data.status).toBe(BgpSessionStatus.OFFLINE);
      expect(mockDelegate.findFirst).toHaveBeenCalledWith({
        where: { id: 's-1', organizationId: orgId },
        include: bgpSessionInclude,
      });
      expect(mockDelegate.update).toHaveBeenCalledWith({
        where: { id: 's-1', organizationId: orgId },
        data: { status: BgpSessionStatus.OFFLINE },
        include: bgpSessionInclude,
      });
    });

    it('rejects cross-tenant FK reassignment via update body', async () => {
      mockDelegate.findFirst.mockResolvedValue(fullSession);
      mockBgpPeerGroupDelegate.findUnique.mockResolvedValue(null);

      await expect(BgpSessionRecord.updateById('s-1', { peerGroupId: 'other-tenant-pg' })).rejects.toThrow(
        NotFoundException,
      );

      expect(mockDelegate.update).not.toHaveBeenCalled();
    });

    it('unlinks the circuit without a reachability check', async () => {
      mockDelegate.findFirst.mockResolvedValue({
        ...fullSession,
        circuitId: 'c-1',
        circuit: { id: 'c-1', cid: 'CKT-1' },
      });
      mockDelegate.update.mockResolvedValue(fullSession);

      await BgpSessionRecord.updateById('s-1', { circuitId: null });

      expect(mockCircuitDelegate.findUnique).not.toHaveBeenCalled();
      expect(mockDelegate.update).toHaveBeenCalledWith(expect.objectContaining({ data: { circuitId: null } }));
    });

    it('drops any client-supplied organizationId from the update body', async () => {
      mockDelegate.findFirst.mockResolvedValue(fullSession);
      mockDelegate.update.mockResolvedValue(fullSession);

      await BgpSessionRecord.updateById('s-1', {
        status: BgpSessionStatus.OFFLINE,
        organizationId: 'victim-org-uuid',
      } as Parameters<typeof BgpSessionRecord.updateById>[1]);

      const updateCall = mockDelegate.update.mock.calls[0][0];
      expect(updateCall.data).not.toHaveProperty('organizationId');
    });
  });

  describe('duplicate names', () => {
    const duplicate = () =>
      new Prisma.PrismaClientKnownRequestError('duplicate', { code: 'P2002', clientVersion: 'test' });

    it('refuses creating a session whose name the organization already uses', async () => {
      mockDelegate.create.mockRejectedValue(duplicate());

      await expect(BgpSessionRecord.create({ name: 'upstream-cogent' })).rejects.toThrow(
        new ConflictException('BGP session name must be unique per organization'),
      );
    });

    it('refuses renaming a session to a name the organization already uses', async () => {
      mockDelegate.findFirst.mockResolvedValue(fullSession);
      mockDelegate.update.mockRejectedValue(duplicate());

      await expect(BgpSessionRecord.updateById('s-1', { name: 'taken' })).rejects.toThrow(
        new ConflictException('BGP session name must be unique per organization'),
      );
    });
  });

  describe('deleteById', () => {
    it('deletes within the scoped org', async () => {
      mockDelegate.findFirst.mockResolvedValue(fullSession);
      await BgpSessionRecord.deleteById('s-1');
      expect(mockDelegate.delete).toHaveBeenCalledWith({
        where: { id: 's-1', organizationId: orgId },
      });
    });
  });
});
