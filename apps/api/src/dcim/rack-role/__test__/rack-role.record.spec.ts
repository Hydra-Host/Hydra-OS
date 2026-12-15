import { ConflictException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RackRolePresenter } from '../rack-role.presenter';
import { RackRoleRecord } from '../rack-role.record';

describe('RackRoleRecord', () => {
  const mockDelegate = {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    count: vi.fn(),
  };

  const fullRole = {
    id: 'rr-1',
    name: 'Compute',
    slug: 'compute',
    color: '#3b82f6',
    description: 'Compute rack',
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    ActiveRecordRegistry.configureForTest({ dcimRackRole: mockDelegate }, () => ({
      organizationId: 'org-1',
      system: true,
    }));
  });

  afterEach(() => vi.clearAllMocks());

  describe('listPaginated', () => {
    it('applies default sort + page size to both findMany and count', async () => {
      mockDelegate.findMany.mockResolvedValue([fullRole]);
      mockDelegate.count.mockResolvedValue(1);

      const result = await RackRoleRecord.listPaginated({});

      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: {}, orderBy: [{ name: 'asc' }, { id: 'asc' }], skip: 0, take: 50 }),
      );
      expect(mockDelegate.count).toHaveBeenCalledWith({ where: {} });
      expect(result.data).toHaveLength(1);
      expect(result.data[0].data.id).toBe('rr-1');
      expect(result.meta).toEqual({ page: 1, pageSize: 50, totalItems: 1, totalPages: 1 });
    });

    it('counts the racks visible to the caller org', async () => {
      mockDelegate.findMany.mockResolvedValue([{ ...fullRole, _count: { racks: 7 } }]);
      mockDelegate.count.mockResolvedValue(1);

      const result = await RackRoleRecord.listPaginated({});

      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ include: { _count: { select: { racks: { where: { organizationId: 'org-1' } } } } } }),
      );
      expect(RackRolePresenter.toResponse(result.data[0]).rackCount).toBe(7);
    });

    it('translates `search` into OR across name and slug with case-insensitive contains', async () => {
      mockDelegate.findMany.mockResolvedValue([]);

      await RackRoleRecord.listPaginated({ search: 'comp' });

      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            AND: [
              {
                OR: [
                  { name: { contains: 'comp', mode: 'insensitive' } },
                  { slug: { contains: 'comp', mode: 'insensitive' } },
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

      const result = await RackRoleRecord.listPaginated({ page: 2, pageSize: 10 });

      expect(mockDelegate.findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 10, take: 10 }));
      expect(result.meta).toEqual({ page: 2, pageSize: 10, totalItems: 25, totalPages: 3 });
    });
  });

  it('finds by id or throws', async () => {
    mockDelegate.findFirst.mockResolvedValueOnce(fullRole);
    const found = await RackRoleRecord.findByIdOrThrow('rr-1');
    expect(found.data.id).toBe('rr-1');
    expect(RackRolePresenter.toResponse(found).rackCount).toBe(0);

    mockDelegate.findFirst.mockResolvedValueOnce(null);
    await expect(RackRoleRecord.findByIdOrThrow('missing')).rejects.toThrow(NotFoundException);
  });

  it('creates with unique slug', async () => {
    mockDelegate.findFirst.mockResolvedValue(null);
    mockDelegate.create.mockResolvedValue(fullRole);

    const result = await RackRoleRecord.createRole({ name: 'Compute', slug: 'compute' });

    expect(mockDelegate.create).toHaveBeenCalledWith({
      data: { name: 'Compute', slug: 'compute' },
    });
    expect(result.data.id).toBe('rr-1');
  });

  it('rejects duplicate slug on create', async () => {
    mockDelegate.findFirst.mockResolvedValue({ id: 'existing' });
    await expect(RackRoleRecord.createRole({ name: 'Compute', slug: 'compute' })).rejects.toThrow(ConflictException);
    expect(mockDelegate.create).not.toHaveBeenCalled();
  });

  it('updates a rack role', async () => {
    mockDelegate.findUnique.mockResolvedValue(fullRole);
    mockDelegate.findFirst.mockResolvedValue(null);
    mockDelegate.update.mockResolvedValue({ ...fullRole, name: 'Compute (Renamed)' });

    const result = await RackRoleRecord.updateById('rr-1', { name: 'Compute (Renamed)' });
    expect(result.data.name).toBe('Compute (Renamed)');
  });

  it('rejects update when slug collides', async () => {
    mockDelegate.findUnique.mockResolvedValue(fullRole);
    mockDelegate.findFirst.mockResolvedValue({ id: 'other' });

    await expect(RackRoleRecord.updateById('rr-1', { slug: 'compute' })).rejects.toThrow(ConflictException);
  });

  it('throws NotFoundException updating missing record', async () => {
    mockDelegate.findUnique.mockResolvedValue(null);
    await expect(RackRoleRecord.updateById('missing', { name: 'x' })).rejects.toThrow(NotFoundException);
  });

  it('deletes a rack role', async () => {
    mockDelegate.findUnique.mockResolvedValue(fullRole);
    await RackRoleRecord.deleteById('rr-1');
    expect(mockDelegate.delete).toHaveBeenCalledWith({ where: { id: 'rr-1' } });
  });

  it('throws NotFoundException deleting missing record', async () => {
    mockDelegate.findUnique.mockResolvedValue(null);
    await expect(RackRoleRecord.deleteById('missing')).rejects.toThrow(NotFoundException);
  });
});
