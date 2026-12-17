// A stored legacy slug can be resent on update (the hub edit form resends every field),
// but changing to a malformed slug is a 400. Drives the real record through a mocked delegate.
import { BadRequestException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import type { ContextService } from 'src/common/context/context.service';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RackRoleService } from '../rack-role.service';

const legacyRole = {
  id: 'rr-1',
  name: 'Compute',
  slug: 'Legacy_Slug',
  color: null,
  description: null,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-02T00:00:00.000Z'),
};

describe('RackRoleService.update slug rule', () => {
  const delegate = { findUnique: vi.fn(), findFirst: vi.fn(), update: vi.fn() };
  const rack = { groupBy: vi.fn() };
  const service = new RackRoleService({ requireInstanceOperator: vi.fn() } as unknown as ContextService);

  beforeEach(() => {
    vi.clearAllMocks();
    ActiveRecordRegistry.configureForTest({ dcimRackRole: delegate, rack }, () => ({
      organizationId: 'org-1',
      system: true,
    }));
    delegate.findUnique.mockResolvedValue(legacyRole);
    delegate.findFirst.mockResolvedValue(null);
    rack.groupBy.mockResolvedValue([]);
  });

  afterEach(() => {
    ActiveRecordRegistry.configureForTest({}, null);
  });

  it('saves when the form resends the unchanged legacy slug', async () => {
    delegate.update.mockResolvedValue({ ...legacyRole, name: 'Compute 2' });

    await expect(
      service.update('rr-1', { name: 'Compute 2', slug: 'Legacy_Slug', color: '3366ff' }),
    ).resolves.toMatchObject({ slug: 'Legacy_Slug', name: 'Compute 2' });
    expect(delegate.update).toHaveBeenCalled();
  });

  it('saves when a whitespace-padded legacy slug comes back trimmed', async () => {
    delegate.findUnique.mockResolvedValue({ ...legacyRole, slug: ' Legacy_Slug ' });
    delegate.update.mockResolvedValue({ ...legacyRole });

    await expect(service.update('rr-1', { slug: 'Legacy_Slug' })).resolves.toMatchObject({ slug: 'Legacy_Slug' });
  });

  it('rejects a changed slug that is not kebab-case and writes nothing', async () => {
    await expect(service.update('rr-1', { slug: 'Other_Slug' })).rejects.toThrow(BadRequestException);
    expect(delegate.update).not.toHaveBeenCalled();
  });

  it('saves a changed kebab-case slug', async () => {
    delegate.update.mockResolvedValue({ ...legacyRole, slug: 'compute' });

    await expect(service.update('rr-1', { slug: 'compute' })).resolves.toMatchObject({ slug: 'compute' });
  });
});
