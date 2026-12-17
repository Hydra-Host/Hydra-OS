import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import { Prisma } from '@repo/database';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CircuitTypeRecord } from '../circuit-type.record';

const knownError = (code: string) => new Prisma.PrismaClientKnownRequestError(code, { code, clientVersion: 'test' });

describe('CircuitTypeRecord', () => {
  const mockDelegate = {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    count: vi.fn(),
  };
  const mockCircuit = { count: vi.fn() };

  const fullType = {
    id: 'ct-1',
    name: 'Cross Connect',
    slug: 'cross-connect',
    color: '22c55e' as string | null,
    description: 'Meet-me-room cross connect' as string | null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-02T00:00:00.000Z'),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    ActiveRecordRegistry.configureForTest({ circuitType: mockDelegate, circuit: mockCircuit }, null);
  });

  afterEach(() => {
    ActiveRecordRegistry.configureForTest({}, null);
  });

  describe('listPaginated', () => {
    it('lists without a request context, with the default sort and page size and no include', async () => {
      mockDelegate.findMany.mockResolvedValue([fullType]);
      mockDelegate.count.mockResolvedValue(1);

      const result = await CircuitTypeRecord.listPaginated({});

      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: {}, orderBy: [{ name: 'asc' }, { id: 'asc' }], skip: 0, take: 50 }),
      );
      expect(mockDelegate.findMany.mock.calls[0]?.[0].include).toBeUndefined();
      expect(result.data[0]?.data).toEqual(fullType);
      expect(result.meta).toEqual({ page: 1, pageSize: 50, totalItems: 1, totalPages: 1 });
    });

    it('searches name and slug case-insensitively and pages from the requested offset', async () => {
      mockDelegate.findMany.mockResolvedValue([]);
      mockDelegate.count.mockResolvedValue(25);

      const result = await CircuitTypeRecord.listPaginated({ page: 2, pageSize: 10, search: 'cross' });

      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            AND: [
              {
                OR: [
                  { name: { contains: 'cross', mode: 'insensitive' } },
                  { slug: { contains: 'cross', mode: 'insensitive' } },
                ],
              },
            ],
          },
          skip: 10,
          take: 10,
        }),
      );
      expect(result.meta).toEqual({ page: 2, pageSize: 10, totalItems: 25, totalPages: 3 });
    });
  });

  describe('findByIdOrThrow', () => {
    it('returns the record or throws 404', async () => {
      mockDelegate.findUnique.mockResolvedValueOnce(fullType);
      await expect(CircuitTypeRecord.findByIdOrThrow('ct-1')).resolves.toMatchObject({ data: fullType });
      expect(mockDelegate.findUnique).toHaveBeenCalledWith({ where: { id: 'ct-1' } });

      mockDelegate.findUnique.mockResolvedValueOnce(null);
      await expect(CircuitTypeRecord.findByIdOrThrow('missing')).rejects.toThrow(NotFoundException);
    });
  });

  describe('createOne', () => {
    it('creates with only the given fields once the slug is free', async () => {
      mockDelegate.findFirst.mockResolvedValue(null);
      mockDelegate.create.mockResolvedValue(fullType);

      const result = await CircuitTypeRecord.createOne({ name: 'Cross Connect', slug: 'cross-connect' });

      expect(mockDelegate.create).toHaveBeenCalledWith({ data: { name: 'Cross Connect', slug: 'cross-connect' } });
      expect(result.data.id).toBe('ct-1');
    });

    it('refuses a taken slug with 409 before writing', async () => {
      mockDelegate.findFirst.mockResolvedValue({ ...fullType, id: 'other' });

      await expect(CircuitTypeRecord.createOne({ name: 'X', slug: 'cross-connect' })).rejects.toThrow(
        'Circuit type slug must be unique',
      );
      expect(mockDelegate.create).not.toHaveBeenCalled();
    });

    it('maps a unique violation of a concurrent create to 409', async () => {
      mockDelegate.findFirst.mockResolvedValue(null);
      mockDelegate.create.mockRejectedValue(knownError('P2002'));

      await expect(CircuitTypeRecord.createOne({ name: 'X', slug: 'cross-connect' })).rejects.toThrow(
        ConflictException,
      );
    });
  });

  describe('updateById', () => {
    it('writes only the supplied fields', async () => {
      mockDelegate.findUnique.mockResolvedValue(fullType);
      mockDelegate.update.mockImplementation(({ data }) => Promise.resolve({ ...fullType, ...data }));

      const result = await CircuitTypeRecord.updateById('ct-1', { name: 'Transit', color: null });

      expect(mockDelegate.update).toHaveBeenCalledWith({
        where: { id: 'ct-1' },
        data: { name: 'Transit', color: null },
      });
      expect(result.data).toMatchObject({ name: 'Transit', color: null, slug: 'cross-connect' });
    });

    it('saves an unchanged legacy slug but refuses a changed one that is not kebab-case', async () => {
      mockDelegate.findUnique.mockResolvedValue({ ...fullType, slug: 'Legacy_Slug' });
      mockDelegate.findFirst.mockResolvedValue(null);
      mockDelegate.update.mockImplementation(({ data }) => Promise.resolve({ ...fullType, slug: 'Legacy_Slug', ...data }));

      await expect(CircuitTypeRecord.updateById('ct-1', { slug: 'Legacy_Slug', name: 'Renamed' })).resolves.toMatchObject(
        { data: { slug: 'Legacy_Slug', name: 'Renamed' } },
      );

      mockDelegate.update.mockClear();
      mockDelegate.findFirst.mockClear();
      await expect(CircuitTypeRecord.updateById('ct-1', { slug: 'Other_Slug' })).rejects.toThrow(BadRequestException);
      expect(mockDelegate.findFirst).not.toHaveBeenCalled();
      expect(mockDelegate.update).not.toHaveBeenCalled();
    });

    it('refuses a slug that another circuit type holds', async () => {
      mockDelegate.findUnique.mockResolvedValue(fullType);
      mockDelegate.findFirst.mockResolvedValue({ ...fullType, id: 'other', slug: 'transit' });

      await expect(CircuitTypeRecord.updateById('ct-1', { slug: 'transit' })).rejects.toThrow(ConflictException);
      expect(mockDelegate.findFirst).toHaveBeenCalledWith({ where: { slug: 'transit', id: { not: 'ct-1' } } });
      expect(mockDelegate.update).not.toHaveBeenCalled();
    });

    it('throws 404 for a missing circuit type', async () => {
      mockDelegate.findUnique.mockResolvedValue(null);

      await expect(CircuitTypeRecord.updateById('missing', { name: 'x' })).rejects.toThrow(NotFoundException);
    });
  });

  describe('deleteById', () => {
    it('deletes a circuit type that no circuit uses', async () => {
      mockDelegate.findUnique.mockResolvedValue(fullType);
      mockCircuit.count.mockResolvedValue(0);

      await expect(CircuitTypeRecord.deleteById('ct-1')).resolves.toMatchObject({ data: fullType });

      expect(mockCircuit.count).toHaveBeenCalledWith({ where: { circuitTypeId: 'ct-1' } });
      expect(mockDelegate.delete).toHaveBeenCalledWith({ where: { id: 'ct-1' } });
    });

    it('refuses with 409 while circuits of any tenant use the type', async () => {
      mockDelegate.findUnique.mockResolvedValue(fullType);
      mockCircuit.count.mockResolvedValue(3);

      await expect(CircuitTypeRecord.deleteById('ct-1')).rejects.toThrow(
        new ConflictException('Cannot delete circuit type: it is in use by 3 circuits.'),
      );
      expect(mockDelegate.delete).not.toHaveBeenCalled();
    });

    it('maps the foreign key refusal of a circuit added after the count to 409', async () => {
      mockDelegate.findUnique.mockResolvedValue(fullType);
      mockCircuit.count.mockResolvedValue(0);
      mockDelegate.delete.mockRejectedValue(knownError('P2003'));

      await expect(CircuitTypeRecord.deleteById('ct-1')).rejects.toThrow(ConflictException);
    });

    it('throws 404 without counting circuits for a missing circuit type', async () => {
      mockDelegate.findUnique.mockResolvedValue(null);

      await expect(CircuitTypeRecord.deleteById('missing')).rejects.toThrow(NotFoundException);
      expect(mockCircuit.count).not.toHaveBeenCalled();
    });
  });
});
