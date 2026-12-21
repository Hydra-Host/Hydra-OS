// Proves applyCoreUpdate stages the shared device fields and keeps a deployed server in its zone.
import { ConflictException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BaremetalRecord } from '../baremetal.record';

describe('BaremetalRecord.applyCoreUpdate', () => {
  const client = {
    device: { findFirst: vi.fn().mockResolvedValue(null) },
    zone: { findUnique: vi.fn().mockResolvedValue({ id: 'zone-2', organizationId: 'sup-1', deletedAt: null }) },
    deviceRackAssignment: { findFirst: vi.fn().mockResolvedValue(null) },
  };

  beforeEach(() => {
    ActiveRecordRegistry.configureForTest(client, () => ({
      organizationId: 'sup-1',
      permissions: new Set(['device:update']),
    }));
  });

  const server = (deployments: { endDate: Date | null }[]) =>
    BaremetalRecord.build({ id: 'device-1', supplierId: 'sup-1', zoneId: 'zone-1', server: { deployments } });

  it('stages the device fields it was given and reports the change', async () => {
    const record = server([]);
    const change = await record.applyCoreUpdate({ name: 'GPU-7', assetTag: 'AT-7', zoneId: 'zone-2' });

    expect(record.data).toMatchObject({ name: 'GPU-7', assetTag: 'AT-7', zoneId: 'zone-2' });
    expect(change).toEqual({
      deviceId: 'device-1',
      fields: ['name', 'assetTag', 'zoneId'],
      displayFields: [],
      previousZoneId: 'zone-1',
    });
  });

  it('refuses to move a deployed server to another zone', async () => {
    await expect(server([{ endDate: null }]).applyCoreUpdate({ zoneId: 'zone-2' })).rejects.toBeInstanceOf(
      ConflictException,
    );
  });
});
