import { ConflictException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AsnRecord } from '../asn.record';

describe('AsnRecord', () => {
  const mockDelegate = {
    findMany: vi.fn(),
    count: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  };

  const mockSessionDelegate = { count: vi.fn().mockResolvedValue(0) };

  const orgId = 'org-1';
  const include = { organization: { select: { id: true, name: true } } };

  const fullAsn = {
    id: 'asn-1',
    asn: 65001n,
    description: null,
    organizationId: orgId,
    organization: { id: orgId, name: 'Acme' },
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  beforeEach(() => {
    vi.resetAllMocks();
    mockSessionDelegate.count.mockResolvedValue(0);
    ActiveRecordRegistry.configureForTest(
      {
        asn: mockDelegate,
        bgpSession: mockSessionDelegate,
      },
      () => ({
        organizationId: orgId,
        permissions: new Set(['network:read', 'network:create', 'network:update', 'network:delete']),
      }),
    );
  });

  afterEach(() => vi.resetAllMocks());

  describe('listPaginated', () => {
    it('auto-scopes by ctx.organizationId and returns the page envelope', async () => {
      mockDelegate.findMany.mockResolvedValue([fullAsn]);
      mockDelegate.count.mockResolvedValue(1);
      const result = await AsnRecord.listPaginated({ page: 1 });
      expect(mockDelegate.findMany).toHaveBeenCalledWith({
        where: { organizationId: orgId },
        orderBy: [{ asn: 'asc' }, { id: 'asc' }],
        skip: 0,
        take: 50,
        include,
      });
      expect(mockDelegate.count).toHaveBeenCalledWith({ where: { organizationId: orgId } });
      expect(result.meta).toEqual({ page: 1, pageSize: 50, totalItems: 1, totalPages: 1 });
    });

    it('matches a numeric search against the asn and the description', async () => {
      mockDelegate.findMany.mockResolvedValue([]);
      mockDelegate.count.mockResolvedValue(0);
      await AsnRecord.listPaginated({ page: 1, search: '65001' });
      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            organizationId: orgId,
            AND: [{ OR: [{ description: { contains: '65001', mode: 'insensitive' } }, { asn: 65001 }] }],
          },
        }),
      );
    });

    it('matches a search typed the way pickers label an ASN', async () => {
      mockDelegate.findMany.mockResolvedValue([]);
      mockDelegate.count.mockResolvedValue(0);
      await AsnRecord.listPaginated({ page: 1, search: 'AS65001' });
      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            organizationId: orgId,
            AND: [{ OR: [{ description: { contains: '65001', mode: 'insensitive' } }, { asn: 65001 }] }],
          },
        }),
      );
    });

    it('matches a 4-byte asn searched in asdot notation', async () => {
      mockDelegate.findMany.mockResolvedValue([]);
      mockDelegate.count.mockResolvedValue(0);
      await AsnRecord.listPaginated({ page: 1, search: 'AS1.10' });
      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            organizationId: orgId,
            AND: [{ OR: [{ description: { contains: '65546', mode: 'insensitive' } }, { asn: 65546 }] }],
          },
        }),
      );
    });

    it('matches a 4-byte asn searched in the bare asdot form session chips show', async () => {
      mockDelegate.findMany.mockResolvedValue([]);
      mockDelegate.count.mockResolvedValue(0);
      await AsnRecord.listPaginated({ page: 1, search: '64086.60910' });
      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            organizationId: orgId,
            AND: [{ OR: [{ description: { contains: '4200001006', mode: 'insensitive' } }, { asn: 4200001006 }] }],
          },
        }),
      );
    });

    it('leaves a text search that merely starts with "as" untouched', async () => {
      mockDelegate.findMany.mockResolvedValue([]);
      mockDelegate.count.mockResolvedValue(0);
      await AsnRecord.listPaginated({ page: 1, search: 'aspen' });
      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            organizationId: orgId,
            AND: [{ OR: [{ description: { contains: 'aspen', mode: 'insensitive' } }] }],
          },
        }),
      );
    });

    it('coerces a Prisma bigint asn to a JS number', async () => {
      mockDelegate.findMany.mockResolvedValue([{ ...fullAsn, asn: 4_294_967_295n }]);
      mockDelegate.count.mockResolvedValue(1);
      const {
        data: [r],
      } = await AsnRecord.listPaginated({ page: 1 });
      expect(r?.data.asn).toBe(4_294_967_295);
      expect(typeof r?.data.asn).toBe('number');
    });
  });

  describe('findByIdOrThrow', () => {
    it('scopes by ctx org', async () => {
      mockDelegate.findFirst.mockResolvedValue(fullAsn);
      const r = await AsnRecord.findByIdOrThrow('asn-1');
      expect(r.data.id).toBe('asn-1');
      expect(mockDelegate.findFirst).toHaveBeenCalledWith({
        where: { id: 'asn-1', organizationId: orgId },
        include,
      });
    });

    it('throws NotFoundException when not in the caller org', async () => {
      mockDelegate.findFirst.mockResolvedValue(null);
      await expect(AsnRecord.findByIdOrThrow('asn-1')).rejects.toThrow(NotFoundException);
    });

    it('cross-tenant isolation: an ASN owned by another tenant is invisible to the caller', async () => {
      const foreignAsn = { ...fullAsn, organizationId: 'other-tenant' };
      mockDelegate.findFirst.mockImplementation((args: { where: { organizationId?: string } }) =>
        Promise.resolve(args.where.organizationId === 'other-tenant' ? foreignAsn : null),
      );

      await expect(AsnRecord.findByIdOrThrow('asn-1')).rejects.toThrow(NotFoundException);
      expect(mockDelegate.findFirst).toHaveBeenCalledWith({
        where: { id: 'asn-1', organizationId: orgId },
        include,
      });
    });
  });

  describe('create', () => {
    it('stamps organizationId from ctx', async () => {
      mockDelegate.create.mockResolvedValue(fullAsn);

      await AsnRecord.create({ asn: 65001, description: 'Primary' });

      expect(mockDelegate.create).toHaveBeenCalledWith({
        data: { asn: 65001, description: 'Primary', organizationId: orgId },
        include,
      });
    });
  });

  describe('updateById', () => {
    it('updates within the scoped org', async () => {
      mockDelegate.findFirst.mockResolvedValue(fullAsn);
      mockDelegate.update.mockResolvedValue({ ...fullAsn, asn: 65002n });

      const r = await AsnRecord.updateById('asn-1', { asn: 65002 });

      expect(r.data.asn).toBe(65002);
      expect(mockDelegate.findFirst).toHaveBeenCalledWith({
        where: { id: 'asn-1', organizationId: orgId },
        include,
      });
      expect(mockDelegate.update).toHaveBeenCalledWith({
        where: { id: 'asn-1', organizationId: orgId },
        data: { asn: 65002 },
        include,
      });
    });
  });

  describe('deleteById', () => {
    it('deletes within the scoped org when no sessions reference it', async () => {
      mockDelegate.findFirst.mockResolvedValue(fullAsn);
      mockSessionDelegate.count.mockResolvedValue(0);
      await AsnRecord.deleteById('asn-1');
      expect(mockDelegate.delete).toHaveBeenCalledWith({
        where: { id: 'asn-1', organizationId: orgId },
      });
    });

    it('throws ConflictException when BGP sessions reference the ASN on either side', async () => {
      mockDelegate.findFirst.mockResolvedValue(fullAsn);
      mockSessionDelegate.count.mockResolvedValue(2);

      await expect(AsnRecord.deleteById('asn-1')).rejects.toThrow(ConflictException);
      await expect(AsnRecord.deleteById('asn-1')).rejects.toThrow(/in use by 2 BGP sessions/);
      expect(mockSessionDelegate.count).toHaveBeenCalledWith({
        where: { OR: [{ localAsnId: 'asn-1' }, { remoteAsnId: 'asn-1' }] },
      });
      expect(mockDelegate.delete).not.toHaveBeenCalled();
    });
  });
});
