import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import type { ContextService } from 'src/common/context/context.service';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RackRoleService } from '../rack-role.service';

const denyOperator = () => {
  throw new ForbiddenException('operator only');
};
const mockContext = (requireInstanceOperator: () => void): ContextService =>
  ({ requireInstanceOperator }) as unknown as ContextService;

describe('RackRoleService catalog writes are operator-only', () => {
  afterEach(() => {
    ActiveRecordRegistry.configureForTest({}, null);
    vi.restoreAllMocks();
  });

  it('denies create/update/delete for a non-operator and never reaches the delegate', async () => {
    const delegate = { findUnique: vi.fn(), findFirst: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn() };
    ActiveRecordRegistry.configureForTest({ dcimRackRole: delegate }, () => ({
      organizationId: 'org-1',
      system: true,
    }));
    const service = new RackRoleService(mockContext(denyOperator));

    await expect(service.create({ name: 'n', slug: 's' })).rejects.toThrow(ForbiddenException);
    await expect(service.update('missing', { name: 'n2' })).rejects.toThrow(ForbiddenException);
    await expect(service.delete('missing')).rejects.toThrow(ForbiddenException);

    expect(delegate.create).not.toHaveBeenCalled();
    expect(delegate.update).not.toHaveBeenCalled();
    expect(delegate.delete).not.toHaveBeenCalled();
  });

  describe('delete once the operator gate passes', () => {
    const role = {
      id: 'rr-1',
      name: 'Compute',
      slug: 'compute',
      color: null,
      description: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const configure = (findUnique: ReturnType<typeof vi.fn>, rackCount: number) => {
      const dcimRackRole = { findUnique, delete: vi.fn().mockResolvedValue(role) };
      const rack = { count: vi.fn().mockResolvedValue(rackCount) };
      const tx = { dcimRackRole, rack, $executeRaw: vi.fn() };
      ActiveRecordRegistry.configureForTest(
        { dcimRackRole, $transaction: (fn: (client: typeof tx) => unknown) => fn(tx) },
        () => ({ organizationId: 'org-1', system: true }),
      );
      return { dcimRackRole, rack };
    };

    it('404s for an unknown role', async () => {
      const findUnique = vi.fn().mockResolvedValue(null);
      configure(findUnique, 0);
      const service = new RackRoleService(mockContext(vi.fn()));

      await expect(service.delete('missing')).rejects.toThrow(NotFoundException);
      expect(findUnique).toHaveBeenCalledWith({ where: { id: 'missing' } });
    });

    it('refuses with 409 while racks still use the role', async () => {
      const { dcimRackRole, rack } = configure(vi.fn().mockResolvedValue(role), 2);
      const service = new RackRoleService(mockContext(vi.fn()));

      await expect(service.delete('rr-1')).rejects.toThrow(ConflictException);
      expect(rack.count).toHaveBeenCalledWith({ where: { roleId: 'rr-1', deletedAt: null } });
      expect(dcimRackRole.delete).not.toHaveBeenCalled();
    });

    it('deletes a role that no rack uses', async () => {
      const { dcimRackRole } = configure(vi.fn().mockResolvedValue(role), 0);
      const service = new RackRoleService(mockContext(vi.fn()));

      await expect(service.delete('rr-1')).resolves.toBeUndefined();
      expect(dcimRackRole.delete).toHaveBeenCalledWith({ where: { id: 'rr-1' } });
    });
  });

  it('reads stay open — list does not gate', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const count = vi.fn().mockResolvedValue(0);
    ActiveRecordRegistry.configureForTest({ dcimRackRole: { findMany, count } }, () => ({
      organizationId: 'org-1',
      system: true,
    }));
    const service = new RackRoleService(mockContext(denyOperator));

    await expect(service.list({ page: 1 })).resolves.toMatchObject({ data: [] });
    expect(findMany).toHaveBeenCalled();
  });

  it('requires dcim:read for list and get, and never reaches the delegate without it', async () => {
    const delegate = { findMany: vi.fn(), count: vi.fn(), findUnique: vi.fn() };
    ActiveRecordRegistry.configureForTest({ dcimRackRole: delegate }, () => ({
      organizationId: 'org-1',
      permissions: new Set<string>(),
    }));
    const service = new RackRoleService(mockContext(vi.fn()));

    await expect(service.list({ page: 1 })).rejects.toThrow(ForbiddenException);
    await expect(service.findById('rr-1')).rejects.toThrow(ForbiddenException);
    expect(delegate.findMany).not.toHaveBeenCalled();
    expect(delegate.findUnique).not.toHaveBeenCalled();
  });
});
