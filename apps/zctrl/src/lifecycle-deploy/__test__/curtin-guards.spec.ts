// Pins the RAID member minimums that the layout pin does not reach, and the label of a slash-only encrypted mountpoint.
// Uses the public curtin.service surface with a fixed LUKS key; the logger is silenced.
import { describe, expect, it, vi } from 'vitest';

import { createCurtinService, CurtinService, DiskGroup, StorageConfig, StorageLayoutError } from '../curtin.service.js';

vi.mock('../../logger/logger.service', () => {
  const quiet = (): Promise<void> => Promise.resolve();
  return { getLogger: () => ({ debug: quiet, info: quiet, warning: quiet, error: quiet }) };
});

const DISK = 480_103_981_056;

async function layoutError(config: string, disks: string[]): Promise<unknown> {
  const curtin = await createCurtinService('/target', [
    { disks, config, format: 'ext4', mountpoint: '/', disk_size: DISK },
  ]);
  try {
    await curtin.buildLayout();
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
}

describe('RAID member minimums', () => {
  it.each([
    ['raid10', 4],
    ['raid6', 4],
  ])('rejects %s with one member fewer than %i', async (level, min) => {
    const disks = ['sda', 'sdb', 'sdc', 'sdd'].slice(0, min - 1);
    const error = await layoutError(level, disks);
    expect(error).toBeInstanceOf(StorageLayoutError);
    expect(error).toMatchObject({
      message: `Failed to build storage layout: RAID level "${level}" requires at least ${min} members; got ${min - 1}`,
    });
  });
});

describe('encrypted volume labels', () => {
  it('labels a slash-only mountpoint as data', async () => {
    const config = new StorageConfig({
      targetDir: '/target',
      diskGroups: [
        new DiskGroup({ disks: ['sda'], config: 'direct', format: 'ext4', mountpoint: '/', diskSize: DISK }),
        new DiskGroup({
          disks: ['sdb'],
          config: 'direct',
          format: 'ext4',
          mountpoint: '//',
          diskSize: DISK,
          encrypt: true,
        }),
      ],
    });
    const curtin = new CurtinService(config, { luksKeyFactory: () => 'key' });
    await curtin.buildLayout();
    expect(curtin.encryptedVolumes.map((v) => v.label)).toEqual(['data']);
  });
});
