import { BadRequestException } from '@nestjs/common';
import type { ContextService } from 'src/common/context/context.service';
import type { PrismaClient } from 'src/prisma/prisma.client';
import { describe, expect, it, vi } from 'vitest';
import type { VlanState } from '../../shared/ipam.types';
import { VlanEntity } from '../vlan.entity';
import { VlanRepository } from '../vlan.repository';

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const GROUP_ID = '33333333-3333-3333-3333-333333333333';
const OTHER_GROUP_ID = '44444444-4444-4444-4444-444444444444';

const existing: VlanState = {
  id: 'vlan-1',
  name: 'storage',
  vid: 50,
  description: null,
  status: 'ACTIVE',
  role: null,
  tagServers: true,
  tagBridges: true,
  organizationId: ORG_ID,
  vrfId: null,
  zoneId: null,
  vlanGroupId: GROUP_ID,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
  deletedAt: null,
};

function makeRepository(group: { minVid: number; maxVid: number } | null) {
  const findFirst = vi.fn().mockResolvedValue(group);
  const prisma = { vlanGroup: { findFirst } };
  const context = { organizationId: ORG_ID };
  const repository = new VlanRepository(prisma as unknown as PrismaClient, context as unknown as ContextService);
  return { repository, findFirst };
}

describe('VlanRepository.listVlans', () => {
  it('joins only live VLAN groups, so a soft deleted group never filters or sorts a list', async () => {
    const queryRaw = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([{ count: 0 }]);
    const repository = new VlanRepository(
      { $queryRaw: queryRaw } as unknown as PrismaClient,
      { organizationId: ORG_ID } as unknown as ContextService,
    );

    await repository.listVlans({ page: 1 });

    const sql = queryRaw.mock.calls.map(([query]) => String((query as { sql: string }).sql)).join('\n');
    expect(sql).toContain('LEFT JOIN "VlanGroup" g ON g.id = v."vlanGroupId" AND g."deletedAt" IS NULL');
  });
});

describe('VlanRepository.ensureReferences', () => {
  it('looks the group up among live groups only', async () => {
    const { repository, findFirst } = makeRepository({ minVid: 10, maxVid: 100 });

    await repository.ensureReferences(VlanEntity.create({ name: 'storage', vid: 50, vlanGroupId: GROUP_ID }, ORG_ID));

    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: GROUP_ID, deletedAt: null }) }),
    );
  });

  it('answers 404 for a soft deleted group', async () => {
    const { repository } = makeRepository(null);

    await expect(
      repository.ensureReferences(VlanEntity.create({ name: 'storage', vid: 50, vlanGroupId: GROUP_ID }, ORG_ID)),
    ).rejects.toThrow('VLAN group not found');
  });

  it('rejects a new vlan whose vid is outside its group range', async () => {
    const { repository } = makeRepository({ minVid: 10, maxVid: 100 });
    const entity = VlanEntity.create({ name: 'storage', vid: 500, vlanGroupId: GROUP_ID }, ORG_ID);

    await expect(repository.ensureReferences(entity)).rejects.toThrow(
      new BadRequestException("VLAN ID 500 is outside the VLAN group's range 10-100"),
    );
  });

  it('accepts a new vlan on either bound of its group range', async () => {
    const { repository } = makeRepository({ minVid: 10, maxVid: 100 });

    await expect(
      repository.ensureReferences(VlanEntity.create({ name: 'low', vid: 10, vlanGroupId: GROUP_ID }, ORG_ID)),
    ).resolves.toBeUndefined();
    await expect(
      repository.ensureReferences(VlanEntity.create({ name: 'high', vid: 100, vlanGroupId: GROUP_ID }, ORG_ID)),
    ).resolves.toBeUndefined();
  });

  it('rechecks the group range when only the vid changes', async () => {
    const { repository, findFirst } = makeRepository({ minVid: 10, maxVid: 100 });
    const entity = VlanEntity.restore(existing);
    entity.applyUpdate({ vid: 101 });

    await expect(repository.ensureReferences(entity)).rejects.toBeInstanceOf(BadRequestException);
    expect(findFirst).toHaveBeenCalledTimes(1);
  });

  it('rejects moving a vlan into a group whose range excludes its vid', async () => {
    const { repository, findFirst } = makeRepository({ minVid: 200, maxVid: 300 });
    const entity = VlanEntity.restore(existing);
    entity.applyUpdate({ vlanGroupId: OTHER_GROUP_ID });

    await expect(repository.ensureReferences(entity)).rejects.toThrow(
      new BadRequestException("VLAN ID 50 is outside the VLAN group's range 200-300"),
    );
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: OTHER_GROUP_ID }) }),
    );
  });

  it('moves a vlan into a group whose range covers its vid', async () => {
    const { repository } = makeRepository({ minVid: 1, maxVid: 99 });
    const entity = VlanEntity.restore(existing);
    entity.applyUpdate({ vlanGroupId: OTHER_GROUP_ID });

    await expect(repository.ensureReferences(entity)).resolves.toBeUndefined();
  });

  it('skips the group lookup when neither the vid nor the group changes', async () => {
    const { repository, findFirst } = makeRepository({ minVid: 10, maxVid: 100 });
    const entity = VlanEntity.restore(existing);
    entity.applyUpdate({ description: 'renamed' });

    await repository.ensureReferences(entity);
    expect(findFirst).not.toHaveBeenCalled();
  });
});
