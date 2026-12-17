// Proves the hub provider and circuit type update paths only check the slug format when the slug
// actually changes, so rows slugged before the rule can still be edited.
import { BadRequestException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import { SLUG_MESSAGE } from '@repo/api-client';
import { CircuitTypeRecord, ProviderRecord } from '@repo/global-catalogs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const LEGACY_SLUG = 'Chaos JUNK/Up';

const catalogs = {
  provider: {
    model: 'provider',
    row: {
      id: 'provider-1',
      name: 'Level 3',
      slug: LEGACY_SLUG,
      description: null,
      comments: null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-02T00:00:00.000Z'),
    },
    update: (slug: string) => ProviderRecord.updateById('provider-1', { slug }),
  },
  circuitType: {
    model: 'circuitType',
    row: {
      id: 'ct-1',
      name: 'Cross Connect',
      slug: LEGACY_SLUG,
      color: null,
      description: null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-02T00:00:00.000Z'),
    },
    update: (slug: string) => CircuitTypeRecord.updateById('ct-1', { slug }),
  },
};

describe.each(Object.entries(catalogs))('hub %s slug update', (_name, catalog) => {
  const mockDelegate = { findUnique: vi.fn(), findFirst: vi.fn(), update: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    ActiveRecordRegistry.configureForTest({ [catalog.model]: mockDelegate }, () => ({
      organizationId: 'org-1',
      system: true,
    }));
    mockDelegate.findUnique.mockResolvedValue(catalog.row);
    mockDelegate.findFirst.mockResolvedValue(null);
    mockDelegate.update.mockImplementation(({ data }) => Promise.resolve({ ...catalog.row, ...data }));
  });

  afterEach(() => {
    ActiveRecordRegistry.configureForTest({}, null);
    vi.clearAllMocks();
  });

  it('saves an unchanged legacy slug instead of locking the row out of editing', async () => {
    const updated = await catalog.update(LEGACY_SLUG);

    expect(updated.data.slug).toBe(LEGACY_SLUG);
    expect(mockDelegate.update).toHaveBeenCalled();
  });

  it('refuses a changed slug that is not URL-safe, before the uniqueness probe or the write', async () => {
    const result = catalog.update('Up/PER Spaces');

    await expect(result).rejects.toBeInstanceOf(BadRequestException);
    await expect(result).rejects.toThrow(SLUG_MESSAGE);
    expect(mockDelegate.findFirst).not.toHaveBeenCalled();
    expect(mockDelegate.update).not.toHaveBeenCalled();
  });

  it('accepts a changed slug that is kebab-case', async () => {
    const updated = await catalog.update('level-3');

    expect(updated.data.slug).toBe('level-3');
  });
});
