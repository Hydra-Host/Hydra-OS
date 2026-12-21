import { changelogAction, diffChangelogSnapshots } from '@repo/utils';
import type { ContextService } from 'src/common/context/context.service';
import { describe, expect, it, vi } from 'vitest';
import type { IpamChangelogWriter } from '../../changelog/changelog.writer';
import type { VlanGroupRepository } from '../vlan-group.repository';
import { VlanGroupService } from '../vlan-group.service';

const group = {
  id: 'vg-1',
  name: 'phx-access',
  description: null,
  minVid: 100,
  maxVid: 199,
  zoneId: 'zone-1',
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
  deletedAt: null,
  zone: { id: 'zone-1', name: 'phx-1' },
  _count: { vlans: 4 },
};

describe('VlanGroupService', () => {
  it('flattens the vlan count of listed groups', async () => {
    const repo = {
      list: vi.fn().mockResolvedValue({ data: [group], meta: { page: 1, pageSize: 50, totalItems: 1, totalPages: 1 } }),
    };
    const context = { organizationId: 'org-1', requirePermission: vi.fn() };
    const service = new VlanGroupService(
      context as unknown as ContextService,
      repo as unknown as VlanGroupRepository,
      { record: vi.fn() } as unknown as IpamChangelogWriter,
    );

    const result = await service.list({ page: 1 });

    expect(result.data[0]).toMatchObject({ zone: { id: 'zone-1', name: 'phx-1' }, vlanCount: 4 });
    expect(result.data[0]).not.toHaveProperty('_count');
    expect(result.data[0]).not.toHaveProperty('deletedAt');
  });

  it('records an update with relations and counts left out of both snapshots', async () => {
    const updated = { ...group, name: 'phx-core' };
    const repo = { findById: vi.fn().mockResolvedValue(group), update: vi.fn().mockResolvedValue(updated) };
    const record = vi.fn();
    const service = new VlanGroupService(
      { organizationId: 'org-1', requirePermission: vi.fn() } as unknown as ContextService,
      repo as unknown as VlanGroupRepository,
      { record } as unknown as IpamChangelogWriter,
    );

    await service.update('vg-1', { name: 'phx-core' });

    const [table, pk, before, after] = record.mock.calls[0];
    expect([table, pk]).toEqual(['VlanGroup', 'vg-1']);
    expect(before).toMatchObject({ name: 'phx-access', zoneId: 'zone-1' });
    expect(after).toMatchObject({ name: 'phx-core' });
    expect(Object.keys(after)).not.toContain('zone');
    expect(Object.keys(after)).not.toContain('_count');
  });

  it('records a soft delete with the stamped row after, so the diff is the deletedAt stamp alone', async () => {
    const deletedAt = new Date('2026-01-02T00:00:00Z');
    const { zone: _zone, _count, ...row } = group;
    const repo = {
      findById: vi.fn().mockResolvedValue(group),
      delete: vi.fn().mockResolvedValue({ ...row, deletedAt }),
    };
    const record = vi.fn<IpamChangelogWriter['record']>();
    const service = new VlanGroupService(
      { organizationId: 'org-1', requirePermission: vi.fn() } as unknown as ContextService,
      repo as unknown as VlanGroupRepository,
      { record } as unknown as IpamChangelogWriter,
    );

    await service.delete('vg-1');

    expect(repo.delete).toHaveBeenCalledWith('vg-1', 'org-1');
    const [table, pk, before, after] = record.mock.calls[0]!;
    expect([table, pk]).toEqual(['VlanGroup', 'vg-1']);
    expect(diffChangelogSnapshots(before, after)).toEqual({
      deletedAt: { before: null, after: deletedAt.toISOString() },
    });
    expect(changelogAction(before, after)).toBe('delete');
  });
});
