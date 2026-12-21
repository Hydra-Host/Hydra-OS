import { NotFoundException } from '@nestjs/common';
import type { TagAssignmentRepository } from '@repo/tags';
import type { ContextService } from 'src/common/context/context.service';
import { describe, expect, it, vi } from 'vitest';
import type { VlanState } from '../../shared/ipam.types';
import type { VlanRepository } from '../vlan.repository';
import { VlanService } from '../vlan.service';

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const ZONE_ID = '22222222-2222-2222-2222-222222222222';
const GROUP_ID = '33333333-3333-3333-3333-333333333333';

const state: VlanState = {
  id: 'vlan-1',
  name: 'storage',
  vid: 120,
  description: null,
  status: 'ACTIVE',
  role: 'MANAGEMENT',
  tagServers: true,
  tagBridges: true,
  organizationId: ORG_ID,
  vrfId: null,
  zoneId: ZONE_ID,
  vlanGroupId: GROUP_ID,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
  deletedAt: null,
};

function makeService(repository: Partial<VlanRepository>) {
  const tagAssignments = {
    tagsByObject: vi
      .fn()
      .mockResolvedValue(new Map([['vlan-1', [{ id: 't1', name: 'core', slug: 'core', color: 'ff0000' }]]])),
  };
  const context = { organizationId: ORG_ID, requirePermission: vi.fn() };
  const service = new VlanService(
    repository as VlanRepository,
    context as unknown as ContextService,
    tagAssignments as unknown as TagAssignmentRepository,
  );
  return { service, tagAssignments };
}

describe('VlanService', () => {
  const relations = new Map([
    [
      'vlan-1',
      {
        id: 'vlan-1',
        vrf: null,
        zone: { id: ZONE_ID, name: 'phx-1' },
        vlanGroup: { id: GROUP_ID, name: 'phx-access', deletedAt: null as Date | null },
        _count: { prefixes: 3 },
      },
    ],
  ]);

  it('nests the zone, group, prefix count and tags on every listed vlan', async () => {
    const { service } = makeService({
      listVlans: vi
        .fn()
        .mockResolvedValue({ data: [state], meta: { page: 1, pageSize: 50, totalItems: 1, totalPages: 1 } }),
      relationsFor: vi.fn().mockResolvedValue(relations),
    });

    const result = await service.listVlans({ page: 1 });

    expect(result.data[0]).toMatchObject({
      vrf: null,
      zone: { id: ZONE_ID, name: 'phx-1' },
      vlanGroup: { id: GROUP_ID, name: 'phx-access' },
      prefixCount: 3,
      tags: [{ id: 't1', name: 'core', slug: 'core', color: 'ff0000' }],
    });
    expect(result.meta.totalItems).toBe(1);
  });

  it('shows a soft deleted VLAN group as no group, without its id', async () => {
    const deleted = new Map([
      ['vlan-1', { ...relations.get('vlan-1')!, vlanGroup: { id: GROUP_ID, name: 'phx-access', deletedAt: new Date() } }],
    ]);
    const { service } = makeService({
      listVlans: vi
        .fn()
        .mockResolvedValue({ data: [state], meta: { page: 1, pageSize: 50, totalItems: 1, totalPages: 1 } }),
      relationsFor: vi.fn().mockResolvedValue(deleted),
    });

    const result = await service.listVlans({ page: 1 });

    expect(result.data[0]).toMatchObject({ vlanGroupId: null, vlanGroup: null });
  });

  it('keeps the id of a live VLAN group', async () => {
    const { service } = makeService({
      listVlans: vi
        .fn()
        .mockResolvedValue({ data: [state], meta: { page: 1, pageSize: 50, totalItems: 1, totalPages: 1 } }),
      relationsFor: vi.fn().mockResolvedValue(relations),
    });

    const result = await service.listVlans({ page: 1 });

    expect(result.data[0]).toMatchObject({ vlanGroupId: GROUP_ID, vlanGroup: { id: GROUP_ID } });
  });

  it('reports the vlan missing when its row vanished between the read and the relations', async () => {
    const { service } = makeService({
      restore: vi.fn().mockResolvedValue({ ...state, id: 'vlan-2' }),
      relationsFor: vi.fn().mockResolvedValue(new Map()),
    });

    await expect(service.findById('vlan-2')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('rejects a create whose vlan group is not visible to the organization', async () => {
    const { service } = makeService({
      ensureValidVid: vi.fn(),
      ensureReferences: vi.fn().mockRejectedValue(new NotFoundException('VLAN group not found')),
      createWithConflictGuard: vi.fn(),
    });

    await expect(service.createVlan({ name: 'storage', vid: 120, vlanGroupId: GROUP_ID })).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});
