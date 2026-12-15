// Pins the curtin storage layout, YAML, LUKS keys, logs and errors through the public curtin.service surface.
// The logger is replaced by a recorder; every expected value is literal.
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { CreateCurtinServiceOptions, CurtinStorageEntry, DiskGroupInit } from '../curtin.service.js';
import {
  computeLegacyPartitionGeometry,
  computeUefiPartitionGeometry,
  createCurtinService,
  CurtinService,
  CurtinServiceError,
  DiskGroup,
  normalizeMdName,
  splitIntoInnerGroups,
  StorageConfig,
  StorageConfigError,
  StorageLayoutError,
} from '../curtin.service.js';

interface LogLine {
  level: string;
  message: string;
  context: unknown;
}

const logs = vi.hoisted((): LogLine[] => []);

vi.mock('../../logger/logger.service', () => {
  const record =
    (level: string) =>
    (message: string, context?: unknown): Promise<void> => {
      logs.push({ level, message, context });
      return Promise.resolve();
    };
  return {
    getLogger: () => ({
      debug: record('debug'),
      info: record('info'),
      warning: record('warning'),
      error: record('error'),
    }),
  };
});

beforeEach(() => {
  logs.length = 0;
});

const DISK = 480_103_981_056;

function root(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { disks: ['sda'], config: 'direct', format: 'ext4', mountpoint: '/', disk_size: DISK, ...overrides };
}

function data(disks: string[], config: string, mountpoint: string, overrides: Record<string, unknown> = {}) {
  return { disks, config, format: 'ext4', mountpoint, disk_size: DISK, ...overrides };
}

function observe(curtin: CurtinService, keyCalls = 0) {
  return {
    storageConfig: curtin.storageConfig,
    yamlContent: curtin.yamlContent,
    bootMounts: curtin.bootMounts,
    efiDisks: curtin.efiDisks,
    grubDisks: curtin.grubDisks,
    encryptedVolumes: curtin.encryptedVolumes,
    counters: { ...curtin.counters },
    groups: curtin.config.diskGroups.map((g) => ({ wipe: g.wipe, encrypt: g.encrypt })),
    keyCalls,
    logs: [...logs],
  };
}

type Observed = ReturnType<typeof observe>;

async function viaFactory(groups: Record<string, unknown>[], options: CreateCurtinServiceOptions): Promise<Observed> {
  const curtin = await createCurtinService('/target', groups, options);
  await curtin.buildLayout();
  return observe(curtin);
}

function countingKeys(): { calls: number; factory: () => string } {
  const state = {
    calls: 0,
    factory: (): string => {
      state.calls += 1;
      return `luks-key-${state.calls}`;
    },
  };
  return state;
}

function directService(inits: DiskGroupInit[], uefi: boolean, keyFactory?: () => string): CurtinService {
  const config = new StorageConfig({
    targetDir: '/target',
    diskGroups: inits.map((init) => new DiskGroup(init)),
    jobId: 'job-luks',
    uefi,
  });
  return new CurtinService(config, { luksKeyFactory: keyFactory ?? null });
}

const scenarios = {
  uefiSingle: () => viaFactory([root()], { uefi: true, jobId: 'job-uefi' }),
  legacySingle: () => viaFactory([root()], { jobId: 'job-legacy' }),
  uefiDirectTwoDisks: () => viaFactory([root({ disks: ['sda', 'sdb'] })], { uefi: true, jobId: 'job-direct2' }),
  uefiRaid1: () =>
    viaFactory([root({ disks: ['sda', 'sdb'], config: 'raid1', format: 'xfs' })], { uefi: true, jobId: 'job-r1' }),
  legacyRaid1: () => viaFactory([root({ disks: ['sda', 'sdb'], config: 'raid1' })], { jobId: 'job-r1-legacy' }),
  dataRaid10AndNestedRaid50: () =>
    viaFactory(
      [
        root(),
        data(['sdb', 'sdc', 'sdd', 'sde'], 'raid10', '/data10', { format: 'xfs' }),
        data(['sdf', 'sdg', 'sdh', 'sdi', 'sdj', 'sdk'], 'raid50', '/data50', { format: 'btrfs' }),
      ],
      { uefi: true, jobId: 'job-nested' },
    ),
  lvm: () =>
    viaFactory(
      [root({ disks: ['sda', 'sdb'], config: 'lvm' }), data(['sdc', 'sdd'], 'lvm', '/data', { format: 'xfs' })],
      {
        uefi: true,
        jobId: 'job-lvm',
      },
    ),
  encrypted: async () => {
    const keys = countingKeys();
    const curtin = directService(
      [
        { disks: ['sda'], config: 'direct', format: 'ext4', mountpoint: '/', diskSize: DISK, encrypt: true },
        { disks: ['sdb'], config: 'direct', format: 'ext4', mountpoint: '/data', diskSize: DISK, encrypt: true },
        {
          disks: ['sdc', 'sdd'],
          config: 'raid1',
          format: 'xfs',
          mountpoint: '/srv/raid',
          diskSize: DISK,
          encrypt: true,
        },
        { disks: ['sde'], config: 'lvm', format: 'ext4', mountpoint: '/mnt/vol/', diskSize: DISK, encrypt: true },
        { disks: ['sdf'], config: 'direct', format: 'ext4', mountpoint: '/home', diskSize: DISK, encrypt: true },
      ],
      true,
      keys.factory,
    );
    await curtin.buildLayout();
    return observe(curtin, keys.calls);
  },
  preserve: () =>
    viaFactory(
      [
        root({ wipe: false }),
        data(['sdb'], 'direct', '/keep', { wipe: false }),
        data(['sdc'], 'lvm', '/keep-null', { wipe: null, encrypt: null }),
        data(['sdd'], 'direct', '/data', { wipe: true }),
      ],
      { jobId: 'job-preserve' },
    ),
  explicitSize: () =>
    viaFactory(
      [
        root({ disks: ['sda', 'sdb'], config: 'raid1', size: 200_000_000_000 }),
        data(['sdc', 'sdd'], 'raid0', '/data', { size: 100_000_000_001 }),
        data(['sde'], 'direct', '/scratch', { size: 50_000_000_000, format: 'xfs' }),
      ],
      { uefi: true, jobId: 'job-size' },
    ),
  legacyExplicitSize: () => viaFactory([root({ size: 20_000_000_000 })], { jobId: 'job-size-legacy' }),
  stringSizes: () =>
    viaFactory(
      [
        root({ disk_size: '480_103_981_056' }),
        data(['sdb'], 'lvm', '/data', { disk_size: ' 1000204886016 ', size: 10_000_000_000 }),
      ],
      { uefi: true, jobId: 'job-strings' },
    ),
  legacyStringSize: () => viaFactory([root({ disk_size: '+240_051_990_528' })], { jobId: 'job-strings-legacy' }),
  collisions: () =>
    viaFactory(
      [
        root({ disks: ['sda', 'sdb'], config: 'raid1', disk_size: 480_103_981_056.75 }),
        data(['sdc', 'sdd'], 'lvm', '/data'),
        data(['sde', 'sdf', 'sdg', 'sdh', 'sdi', 'sdj'], 'raid50', '/bulk'),
      ],
      {
        jobId: 'job-collide',
        mdNames: new Set<unknown>(['md0', '/dev/md1', ' md3 ', 'nvme0n1', 7, 'md5p1']),
        vgNames: new Set<unknown>(['vg0', 'vg1', 'vg3']),
      },
    ),
};

const UEFI_SINGLE_YAML = `storage:
  version: 2
  config:
  - grub_device: false
    id: disk-sda
    path: /dev/sda
    preserve: false
    type: disk
    ptable: gpt
  - device: disk-sda
    id: partition-0
    number: 1
    offset: 1048576
    size: 1127219200
    type: partition
    preserve: false
    wipe: superblock
    flag: boot
    grub_device: true
  - fstype: fat32
    id: format-0
    preserve: false
    type: format
    volume: partition-0
  - device: disk-sda
    id: partition-1
    number: 2
    offset: 1128267776
    size: 478970454015
    type: partition
    preserve: false
    wipe: superblock
  - fstype: ext4
    id: format-1
    preserve: false
    type: format
    volume: partition-1
    extra_options:
    - '-E'
    - nodiscard
  - device: format-1
    id: mount-1
    path: /
    type: mount
  - device: format-0
    id: mount-0
    path: /boot/efi
    type: mount
`;

const LEGACY_SINGLE_YAML = `storage:
  version: 2
  config:
  - grub_device: true
    id: disk-sda
    path: /dev/sda
    preserve: false
    type: disk
    ptable: gpt
  - device: disk-sda
    id: partition-0
    number: 1
    offset: 1048576
    size: 1048576
    type: partition
    preserve: false
    wipe: superblock
    flag: bios_grub
  - device: disk-sda
    id: partition-1
    number: 2
    offset: 2097152
    size: 2147483648
    type: partition
    preserve: false
    wipe: superblock
  - device: disk-sda
    id: partition-2
    number: 3
    offset: 2149580800
    size: 477949140991
    type: partition
    preserve: false
    wipe: superblock
  - fstype: ext4
    id: format-0
    preserve: false
    type: format
    volume: partition-1
    extra_options:
    - '-E'
    - nodiscard
  - fstype: ext4
    id: format-1
    preserve: false
    type: format
    volume: partition-2
    extra_options:
    - '-E'
    - nodiscard
  - device: format-1
    id: mount-1
    path: /
    type: mount
  - device: format-0
    id: mount-0
    path: /boot
    type: mount
`;

const UEFI_DIRECT_TWO_DISKS_YAML = `storage:
  version: 2
  config:
  - grub_device: false
    id: disk-sda
    path: /dev/sda
    preserve: false
    type: disk
    ptable: gpt
  - device: disk-sda
    id: partition-0
    number: 1
    offset: 1048576
    size: 1127219200
    type: partition
    preserve: false
    wipe: superblock
    flag: boot
    grub_device: true
  - fstype: fat32
    id: format-0
    preserve: false
    type: format
    volume: partition-0
  - device: disk-sda
    id: partition-1
    number: 2
    offset: 1128267776
    size: 478970454015
    type: partition
    preserve: false
    wipe: superblock
  - fstype: ext4
    id: format-1
    preserve: false
    type: format
    volume: partition-1
    extra_options:
    - '-E'
    - nodiscard
  - device: format-1
    id: mount-1
    path: /
    type: mount
  - device: format-0
    id: mount-0
    path: /boot/efi
    type: mount
`;

const UEFI_RAID_1_YAML = `storage:
  version: 2
  config:
  - grub_device: false
    id: disk-sda
    path: /dev/sda
    preserve: false
    type: disk
    ptable: gpt
  - device: disk-sda
    id: partition-0
    number: 1
    offset: 1048576
    size: 1127219200
    type: partition
    preserve: false
    wipe: superblock
    flag: boot
    grub_device: true
  - fstype: fat32
    id: format-0
    preserve: false
    type: format
    volume: partition-0
  - device: disk-sda
    id: partition-1
    number: 2
    offset: 1128267776
    size: 478970454015
    type: partition
    preserve: false
    wipe: superblock
  - grub_device: false
    id: disk-sdb
    path: /dev/sdb
    preserve: false
    type: disk
    ptable: gpt
  - device: disk-sdb
    id: partition-2
    number: 1
    offset: 1048576
    size: 1127219200
    type: partition
    preserve: false
    wipe: superblock
    flag: boot
    grub_device: true
  - fstype: fat32
    id: format-1
    preserve: false
    type: format
    volume: partition-2
  - device: disk-sdb
    id: partition-3
    number: 2
    offset: 1128267776
    size: 478970454015
    type: partition
    preserve: false
    wipe: superblock
  - devices:
    - partition-1
    - partition-3
    id: raid-0
    name: md0
    raidlevel: raid1
    type: raid
    preserve: false
    wipe: superblock
  - fstype: xfs
    id: format-2
    preserve: false
    type: format
    volume: raid-0
    extra_options:
    - '-K'
  - device: format-2
    id: mount-2
    path: /
    type: mount
  - device: format-0
    id: mount-0
    path: /boot/efi
    type: mount
  - device: format-1
    id: mount-1
    path: /boot/efi2
    type: mount
`;

const LEGACY_RAID_1_YAML = `storage:
  version: 2
  config:
  - grub_device: true
    id: disk-sda
    path: /dev/sda
    preserve: false
    type: disk
    ptable: gpt
  - device: disk-sda
    id: partition-0
    number: 1
    offset: 1048576
    size: 1048576
    type: partition
    preserve: false
    wipe: superblock
    flag: bios_grub
  - device: disk-sda
    id: partition-1
    number: 2
    offset: 2097152
    size: 2147483648
    type: partition
    preserve: false
    wipe: superblock
  - device: disk-sda
    id: partition-2
    number: 3
    offset: 2149580800
    size: 477949140991
    type: partition
    preserve: false
    wipe: superblock
  - grub_device: true
    id: disk-sdb
    path: /dev/sdb
    preserve: false
    type: disk
    ptable: gpt
  - device: disk-sdb
    id: partition-3
    number: 1
    offset: 1048576
    size: 1048576
    type: partition
    preserve: false
    wipe: superblock
    flag: bios_grub
  - device: disk-sdb
    id: partition-4
    number: 2
    offset: 2097152
    size: 2147483648
    type: partition
    preserve: false
    wipe: superblock
  - device: disk-sdb
    id: partition-5
    number: 3
    offset: 2149580800
    size: 477949140991
    type: partition
    preserve: false
    wipe: superblock
  - devices:
    - partition-1
    - partition-4
    id: raid-0
    name: md0
    raidlevel: raid1
    type: raid
    preserve: false
    wipe: superblock
  - fstype: ext4
    id: format-0
    preserve: false
    type: format
    volume: raid-0
    extra_options:
    - '-E'
    - nodiscard
  - devices:
    - partition-2
    - partition-5
    id: raid-1
    name: md1
    raidlevel: raid1
    type: raid
    preserve: false
    wipe: superblock
  - fstype: ext4
    id: format-1
    preserve: false
    type: format
    volume: raid-1
    extra_options:
    - '-E'
    - nodiscard
  - device: format-1
    id: mount-1
    path: /
    type: mount
  - device: format-0
    id: mount-0
    path: /boot
    type: mount
`;

const DATA_RAID_10AND_NESTED_RAID_50_YAML = `storage:
  version: 2
  config:
  - grub_device: false
    id: disk-sda
    path: /dev/sda
    preserve: false
    type: disk
    ptable: gpt
  - device: disk-sda
    id: partition-0
    number: 1
    offset: 1048576
    size: 1127219200
    type: partition
    preserve: false
    wipe: superblock
    flag: boot
    grub_device: true
  - fstype: fat32
    id: format-0
    preserve: false
    type: format
    volume: partition-0
  - device: disk-sda
    id: partition-1
    number: 2
    offset: 1128267776
    size: 478970454015
    type: partition
    preserve: false
    wipe: superblock
  - fstype: ext4
    id: format-1
    preserve: false
    type: format
    volume: partition-1
    extra_options:
    - '-E'
    - nodiscard
  - device: format-1
    id: mount-1
    path: /
    type: mount
  - grub_device: false
    id: disk-sdb
    path: /dev/sdb
    preserve: false
    type: disk
    ptable: gpt
  - grub_device: false
    id: disk-sdc
    path: /dev/sdc
    preserve: false
    type: disk
    ptable: gpt
  - grub_device: false
    id: disk-sdd
    path: /dev/sdd
    preserve: false
    type: disk
    ptable: gpt
  - grub_device: false
    id: disk-sde
    path: /dev/sde
    preserve: false
    type: disk
    ptable: gpt
  - devices:
    - disk-sdb
    - disk-sdc
    - disk-sdd
    - disk-sde
    id: raid-0
    name: md0
    raidlevel: raid10
    type: raid
    preserve: false
    wipe: superblock
  - fstype: xfs
    id: format-2
    preserve: false
    type: format
    volume: raid-0
    extra_options:
    - '-K'
  - device: format-2
    id: mount-2
    path: /data10
    type: mount
    options: nofail,defaults
  - grub_device: false
    id: disk-sdf
    path: /dev/sdf
    preserve: false
    type: disk
    ptable: gpt
  - grub_device: false
    id: disk-sdg
    path: /dev/sdg
    preserve: false
    type: disk
    ptable: gpt
  - grub_device: false
    id: disk-sdh
    path: /dev/sdh
    preserve: false
    type: disk
    ptable: gpt
  - grub_device: false
    id: disk-sdi
    path: /dev/sdi
    preserve: false
    type: disk
    ptable: gpt
  - grub_device: false
    id: disk-sdj
    path: /dev/sdj
    preserve: false
    type: disk
    ptable: gpt
  - grub_device: false
    id: disk-sdk
    path: /dev/sdk
    preserve: false
    type: disk
    ptable: gpt
  - devices:
    - disk-sdf
    - disk-sdg
    - disk-sdh
    id: raid-1
    name: md1
    raidlevel: raid5
    type: raid
    preserve: false
    wipe: superblock
  - devices:
    - disk-sdi
    - disk-sdj
    - disk-sdk
    id: raid-2
    name: md2
    raidlevel: raid5
    type: raid
    preserve: false
    wipe: superblock
  - devices:
    - raid-1
    - raid-2
    id: raid-3
    name: md3
    raidlevel: raid0
    type: raid
    preserve: false
    wipe: superblock
  - fstype: btrfs
    id: format-3
    preserve: false
    type: format
    volume: raid-3
  - device: format-3
    id: mount-3
    path: /data50
    type: mount
    options: nofail,defaults
  - device: format-0
    id: mount-0
    path: /boot/efi
    type: mount
`;

const LVM_YAML = `storage:
  version: 2
  config:
  - grub_device: false
    id: disk-sda
    path: /dev/sda
    preserve: false
    type: disk
    ptable: gpt
  - device: disk-sda
    id: partition-0
    number: 1
    offset: 1048576
    size: 1127219200
    type: partition
    preserve: false
    wipe: superblock
    flag: boot
    grub_device: true
  - fstype: fat32
    id: format-0
    preserve: false
    type: format
    volume: partition-0
  - device: disk-sda
    id: partition-1
    number: 2
    offset: 1128267776
    size: 478970454015
    type: partition
    preserve: false
    wipe: superblock
  - grub_device: false
    id: disk-sdb
    path: /dev/sdb
    preserve: false
    type: disk
    ptable: gpt
  - device: disk-sdb
    id: partition-2
    number: 1
    offset: 1048576
    size: 1127219200
    type: partition
    preserve: false
    wipe: superblock
    flag: boot
    grub_device: true
  - fstype: fat32
    id: format-1
    preserve: false
    type: format
    volume: partition-2
  - device: disk-sdb
    id: partition-3
    number: 2
    offset: 1128267776
    size: 478970454015
    type: partition
    preserve: false
    wipe: superblock
  - devices:
    - partition-1
    - partition-3
    id: lvm_volgroup-0
    name: vg0
    type: lvm_volgroup
    preserve: false
    wipe: superblock
  - id: lvm_partition-0
    name: lv-0
    type: lvm_partition
    volgroup: lvm_volgroup-0
    preserve: false
    wipe: superblock
  - fstype: ext4
    id: format-2
    preserve: false
    type: format
    volume: lvm_partition-0
    extra_options:
    - '-E'
    - nodiscard
  - device: format-2
    id: mount-2
    path: /
    type: mount
  - grub_device: false
    id: disk-sdc
    path: /dev/sdc
    preserve: false
    type: disk
    ptable: gpt
  - grub_device: false
    id: disk-sdd
    path: /dev/sdd
    preserve: false
    type: disk
    ptable: gpt
  - devices:
    - disk-sdc
    - disk-sdd
    id: lvm_volgroup-1
    name: vg1
    type: lvm_volgroup
    preserve: false
    wipe: superblock
  - id: lvm_partition-1
    name: lv-1
    type: lvm_partition
    volgroup: lvm_volgroup-1
    preserve: false
    wipe: superblock
  - fstype: xfs
    id: format-3
    preserve: false
    type: format
    volume: lvm_partition-1
    extra_options:
    - '-K'
  - device: format-3
    id: mount-3
    path: /data
    type: mount
    options: nofail,defaults
  - device: format-0
    id: mount-0
    path: /boot/efi
    type: mount
  - device: format-1
    id: mount-1
    path: /boot/efi2
    type: mount
`;

const ENCRYPTED_YAML = `storage:
  version: 2
  config:
  - grub_device: false
    id: disk-sda
    path: /dev/sda
    preserve: false
    type: disk
    ptable: gpt
  - device: disk-sda
    id: partition-0
    number: 1
    offset: 1048576
    size: 1127219200
    type: partition
    preserve: false
    wipe: superblock
    flag: boot
    grub_device: true
  - fstype: fat32
    id: format-0
    preserve: false
    type: format
    volume: partition-0
  - device: disk-sda
    id: partition-1
    number: 2
    offset: 1128267776
    size: 478970454015
    type: partition
    preserve: false
    wipe: superblock
  - fstype: ext4
    id: format-1
    preserve: false
    type: format
    volume: partition-1
    extra_options:
    - '-E'
    - nodiscard
  - device: format-1
    id: mount-1
    path: /
    type: mount
  - grub_device: false
    id: disk-sdb
    path: /dev/sdb
    preserve: false
    type: disk
    ptable: gpt
  - id: dm_crypt-0
    type: dm_crypt
    dm_name: crypt-0
    volume: disk-sdb
    key: luks-key-1
    preserve: false
  - fstype: ext4
    id: format-2
    preserve: false
    type: format
    volume: dm_crypt-0
    extra_options:
    - '-E'
    - nodiscard
  - device: format-2
    id: mount-2
    path: /data
    type: mount
    options: nofail,defaults
  - grub_device: false
    id: disk-sdc
    path: /dev/sdc
    preserve: false
    type: disk
    ptable: gpt
  - grub_device: false
    id: disk-sdd
    path: /dev/sdd
    preserve: false
    type: disk
    ptable: gpt
  - devices:
    - disk-sdc
    - disk-sdd
    id: raid-0
    name: md0
    raidlevel: raid1
    type: raid
    preserve: false
    wipe: superblock
  - id: dm_crypt-1
    type: dm_crypt
    dm_name: crypt-1
    volume: raid-0
    key: luks-key-2
    preserve: false
  - fstype: xfs
    id: format-3
    preserve: false
    type: format
    volume: dm_crypt-1
    extra_options:
    - '-K'
  - device: format-3
    id: mount-3
    path: /srv/raid
    type: mount
    options: nofail,defaults
  - grub_device: false
    id: disk-sde
    path: /dev/sde
    preserve: false
    type: disk
    ptable: gpt
  - devices:
    - disk-sde
    id: lvm_volgroup-0
    name: vg0
    type: lvm_volgroup
    preserve: false
    wipe: superblock
  - id: lvm_partition-0
    name: lv-0
    type: lvm_partition
    volgroup: lvm_volgroup-0
    preserve: false
    wipe: superblock
  - id: dm_crypt-2
    type: dm_crypt
    dm_name: crypt-2
    volume: lvm_partition-0
    key: luks-key-3
    preserve: false
  - fstype: ext4
    id: format-4
    preserve: false
    type: format
    volume: dm_crypt-2
    extra_options:
    - '-E'
    - nodiscard
  - device: format-4
    id: mount-4
    path: /mnt/vol/
    type: mount
    options: nofail,defaults
  - grub_device: false
    id: disk-sdf
    path: /dev/sdf
    preserve: false
    type: disk
    ptable: gpt
  - fstype: ext4
    id: format-5
    preserve: false
    type: format
    volume: disk-sdf
    extra_options:
    - '-E'
    - nodiscard
  - device: format-5
    id: mount-5
    path: /home
    type: mount
    options: nofail,defaults
  - device: format-0
    id: mount-0
    path: /boot/efi
    type: mount
`;

const PRESERVE_YAML = `storage:
  version: 2
  config:
  - grub_device: true
    id: disk-sda
    path: /dev/sda
    preserve: false
    type: disk
    ptable: gpt
  - device: disk-sda
    id: partition-0
    number: 1
    offset: 1048576
    size: 1048576
    type: partition
    preserve: false
    wipe: superblock
    flag: bios_grub
  - device: disk-sda
    id: partition-1
    number: 2
    offset: 2097152
    size: 2147483648
    type: partition
    preserve: false
    wipe: superblock
  - device: disk-sda
    id: partition-2
    number: 3
    offset: 2149580800
    size: 477949140991
    type: partition
    preserve: false
    wipe: superblock
  - fstype: ext4
    id: format-0
    preserve: false
    type: format
    volume: partition-1
    extra_options:
    - '-E'
    - nodiscard
  - fstype: ext4
    id: format-1
    preserve: false
    type: format
    volume: partition-2
    extra_options:
    - '-E'
    - nodiscard
  - device: format-1
    id: mount-1
    path: /
    type: mount
  - grub_device: false
    id: disk-sdd
    path: /dev/sdd
    preserve: false
    type: disk
    ptable: gpt
  - fstype: ext4
    id: format-2
    preserve: false
    type: format
    volume: disk-sdd
    extra_options:
    - '-E'
    - nodiscard
  - device: format-2
    id: mount-2
    path: /data
    type: mount
    options: nofail,defaults
  - device: format-0
    id: mount-0
    path: /boot
    type: mount
`;

const EXPLICIT_SIZE_YAML = `storage:
  version: 2
  config:
  - grub_device: false
    id: disk-sda
    path: /dev/sda
    preserve: false
    type: disk
    ptable: gpt
  - device: disk-sda
    id: partition-0
    number: 1
    offset: 1048576
    size: 1127219200
    type: partition
    preserve: false
    wipe: superblock
    flag: boot
    grub_device: true
  - fstype: fat32
    id: format-0
    preserve: false
    type: format
    volume: partition-0
  - device: disk-sda
    id: partition-1
    number: 2
    offset: 1128267776
    size: 200000000000
    type: partition
    preserve: false
    wipe: superblock
  - grub_device: false
    id: disk-sdb
    path: /dev/sdb
    preserve: false
    type: disk
    ptable: gpt
  - device: disk-sdb
    id: partition-2
    number: 1
    offset: 1048576
    size: 1127219200
    type: partition
    preserve: false
    wipe: superblock
    flag: boot
    grub_device: true
  - fstype: fat32
    id: format-1
    preserve: false
    type: format
    volume: partition-2
  - device: disk-sdb
    id: partition-3
    number: 2
    offset: 1128267776
    size: 200000000000
    type: partition
    preserve: false
    wipe: superblock
  - devices:
    - partition-1
    - partition-3
    id: raid-0
    name: md0
    raidlevel: raid1
    type: raid
    preserve: false
    wipe: superblock
  - fstype: ext4
    id: format-2
    preserve: false
    type: format
    volume: raid-0
    extra_options:
    - '-E'
    - nodiscard
  - device: format-2
    id: mount-2
    path: /
    type: mount
  - grub_device: false
    id: disk-sdc
    path: /dev/sdc
    preserve: false
    type: disk
    ptable: gpt
  - device: disk-sdc
    id: partition-4
    number: 1
    offset: 1048576
    size: 50000000001
    type: partition
    preserve: false
    wipe: superblock
  - grub_device: false
    id: disk-sdd
    path: /dev/sdd
    preserve: false
    type: disk
    ptable: gpt
  - device: disk-sdd
    id: partition-5
    number: 1
    offset: 1048576
    size: 50000000001
    type: partition
    preserve: false
    wipe: superblock
  - devices:
    - partition-4
    - partition-5
    id: raid-1
    name: md1
    raidlevel: raid0
    type: raid
    preserve: false
    wipe: superblock
  - fstype: ext4
    id: format-3
    preserve: false
    type: format
    volume: raid-1
    extra_options:
    - '-E'
    - nodiscard
  - device: format-3
    id: mount-3
    path: /data
    type: mount
    options: nofail,defaults
  - grub_device: false
    id: disk-sde
    path: /dev/sde
    preserve: false
    type: disk
    ptable: gpt
  - device: disk-sde
    id: partition-6
    number: 1
    offset: 1048576
    size: 50000000000
    type: partition
    preserve: false
    wipe: superblock
  - fstype: xfs
    id: format-4
    preserve: false
    type: format
    volume: partition-6
    extra_options:
    - '-K'
  - device: format-4
    id: mount-4
    path: /scratch
    type: mount
    options: nofail,defaults
  - device: format-0
    id: mount-0
    path: /boot/efi
    type: mount
  - device: format-1
    id: mount-1
    path: /boot/efi2
    type: mount
`;

const LEGACY_EXPLICIT_SIZE_YAML = `storage:
  version: 2
  config:
  - grub_device: true
    id: disk-sda
    path: /dev/sda
    preserve: false
    type: disk
    ptable: gpt
  - device: disk-sda
    id: partition-0
    number: 1
    offset: 1048576
    size: 1048576
    type: partition
    preserve: false
    wipe: superblock
    flag: bios_grub
  - device: disk-sda
    id: partition-1
    number: 2
    offset: 2097152
    size: 2147483648
    type: partition
    preserve: false
    wipe: superblock
  - device: disk-sda
    id: partition-2
    number: 3
    offset: 2149580800
    size: 20000000000
    type: partition
    preserve: false
    wipe: superblock
  - fstype: ext4
    id: format-0
    preserve: false
    type: format
    volume: partition-1
    extra_options:
    - '-E'
    - nodiscard
  - fstype: ext4
    id: format-1
    preserve: false
    type: format
    volume: partition-2
    extra_options:
    - '-E'
    - nodiscard
  - device: format-1
    id: mount-1
    path: /
    type: mount
  - device: format-0
    id: mount-0
    path: /boot
    type: mount
`;

const STRING_SIZES_YAML = `storage:
  version: 2
  config:
  - grub_device: false
    id: disk-sda
    path: /dev/sda
    preserve: false
    type: disk
    ptable: gpt
  - device: disk-sda
    id: partition-0
    number: 1
    offset: 1048576
    size: 1127219200
    type: partition
    preserve: false
    wipe: superblock
    flag: boot
    grub_device: true
  - fstype: fat32
    id: format-0
    preserve: false
    type: format
    volume: partition-0
  - device: disk-sda
    id: partition-1
    number: 2
    offset: 1128267776
    size: 478970454015
    type: partition
    preserve: false
    wipe: superblock
  - fstype: ext4
    id: format-1
    preserve: false
    type: format
    volume: partition-1
    extra_options:
    - '-E'
    - nodiscard
  - device: format-1
    id: mount-1
    path: /
    type: mount
  - grub_device: false
    id: disk-sdb
    path: /dev/sdb
    preserve: false
    type: disk
    ptable: gpt
  - device: disk-sdb
    id: partition-2
    number: 1
    offset: 1048576
    size: 10000000000
    type: partition
    preserve: false
    wipe: superblock
  - devices:
    - partition-2
    id: lvm_volgroup-0
    name: vg0
    type: lvm_volgroup
    preserve: false
    wipe: superblock
  - id: lvm_partition-0
    name: lv-0
    type: lvm_partition
    volgroup: lvm_volgroup-0
    preserve: false
    wipe: superblock
  - fstype: ext4
    id: format-2
    preserve: false
    type: format
    volume: lvm_partition-0
    extra_options:
    - '-E'
    - nodiscard
  - device: format-2
    id: mount-2
    path: /data
    type: mount
    options: nofail,defaults
  - device: format-0
    id: mount-0
    path: /boot/efi
    type: mount
`;

const LEGACY_STRING_SIZE_YAML = `storage:
  version: 2
  config:
  - grub_device: true
    id: disk-sda
    path: /dev/sda
    preserve: false
    type: disk
    ptable: gpt
  - device: disk-sda
    id: partition-0
    number: 1
    offset: 1048576
    size: 1048576
    type: partition
    preserve: false
    wipe: superblock
    flag: bios_grub
  - device: disk-sda
    id: partition-1
    number: 2
    offset: 2097152
    size: 2147483648
    type: partition
    preserve: false
    wipe: superblock
  - device: disk-sda
    id: partition-2
    number: 3
    offset: 2149580800
    size: 237897150463
    type: partition
    preserve: false
    wipe: superblock
  - fstype: ext4
    id: format-0
    preserve: false
    type: format
    volume: partition-1
    extra_options:
    - '-E'
    - nodiscard
  - fstype: ext4
    id: format-1
    preserve: false
    type: format
    volume: partition-2
    extra_options:
    - '-E'
    - nodiscard
  - device: format-1
    id: mount-1
    path: /
    type: mount
  - device: format-0
    id: mount-0
    path: /boot
    type: mount
`;

const COLLISIONS_YAML = `storage:
  version: 2
  config:
  - grub_device: true
    id: disk-sda
    path: /dev/sda
    preserve: false
    type: disk
    ptable: gpt
  - device: disk-sda
    id: partition-0
    number: 1
    offset: 1048576
    size: 1048576
    type: partition
    preserve: false
    wipe: superblock
    flag: bios_grub
  - device: disk-sda
    id: partition-1
    number: 2
    offset: 2097152
    size: 2147483648
    type: partition
    preserve: false
    wipe: superblock
  - device: disk-sda
    id: partition-2
    number: 3
    offset: 2149580800
    size: 477949140991
    type: partition
    preserve: false
    wipe: superblock
  - grub_device: true
    id: disk-sdb
    path: /dev/sdb
    preserve: false
    type: disk
    ptable: gpt
  - device: disk-sdb
    id: partition-3
    number: 1
    offset: 1048576
    size: 1048576
    type: partition
    preserve: false
    wipe: superblock
    flag: bios_grub
  - device: disk-sdb
    id: partition-4
    number: 2
    offset: 2097152
    size: 2147483648
    type: partition
    preserve: false
    wipe: superblock
  - device: disk-sdb
    id: partition-5
    number: 3
    offset: 2149580800
    size: 477949140991
    type: partition
    preserve: false
    wipe: superblock
  - devices:
    - partition-1
    - partition-4
    id: raid-2
    name: md2
    raidlevel: raid1
    type: raid
    preserve: false
    wipe: superblock
  - fstype: ext4
    id: format-0
    preserve: false
    type: format
    volume: raid-2
    extra_options:
    - '-E'
    - nodiscard
  - devices:
    - partition-2
    - partition-5
    id: raid-4
    name: md4
    raidlevel: raid1
    type: raid
    preserve: false
    wipe: superblock
  - fstype: ext4
    id: format-1
    preserve: false
    type: format
    volume: raid-4
    extra_options:
    - '-E'
    - nodiscard
  - device: format-1
    id: mount-1
    path: /
    type: mount
  - grub_device: false
    id: disk-sdc
    path: /dev/sdc
    preserve: false
    type: disk
    ptable: gpt
  - grub_device: false
    id: disk-sdd
    path: /dev/sdd
    preserve: false
    type: disk
    ptable: gpt
  - devices:
    - disk-sdc
    - disk-sdd
    id: lvm_volgroup-2
    name: vg2
    type: lvm_volgroup
    preserve: false
    wipe: superblock
  - id: lvm_partition-0
    name: lv-0
    type: lvm_partition
    volgroup: lvm_volgroup-2
    preserve: false
    wipe: superblock
  - fstype: ext4
    id: format-2
    preserve: false
    type: format
    volume: lvm_partition-0
    extra_options:
    - '-E'
    - nodiscard
  - device: format-2
    id: mount-2
    path: /data
    type: mount
    options: nofail,defaults
  - grub_device: false
    id: disk-sde
    path: /dev/sde
    preserve: false
    type: disk
    ptable: gpt
  - grub_device: false
    id: disk-sdf
    path: /dev/sdf
    preserve: false
    type: disk
    ptable: gpt
  - grub_device: false
    id: disk-sdg
    path: /dev/sdg
    preserve: false
    type: disk
    ptable: gpt
  - grub_device: false
    id: disk-sdh
    path: /dev/sdh
    preserve: false
    type: disk
    ptable: gpt
  - grub_device: false
    id: disk-sdi
    path: /dev/sdi
    preserve: false
    type: disk
    ptable: gpt
  - grub_device: false
    id: disk-sdj
    path: /dev/sdj
    preserve: false
    type: disk
    ptable: gpt
  - devices:
    - disk-sde
    - disk-sdf
    - disk-sdg
    id: raid-5
    name: md5
    raidlevel: raid5
    type: raid
    preserve: false
    wipe: superblock
  - devices:
    - disk-sdh
    - disk-sdi
    - disk-sdj
    id: raid-6
    name: md6
    raidlevel: raid5
    type: raid
    preserve: false
    wipe: superblock
  - devices:
    - raid-5
    - raid-6
    id: raid-7
    name: md7
    raidlevel: raid0
    type: raid
    preserve: false
    wipe: superblock
  - fstype: ext4
    id: format-3
    preserve: false
    type: format
    volume: raid-7
    extra_options:
    - '-E'
    - nodiscard
  - device: format-3
    id: mount-3
    path: /bulk
    type: mount
    options: nofail,defaults
  - device: format-0
    id: mount-0
    path: /boot
    type: mount
`;

describe('curtin layouts', () => {
  it('lays out a single UEFI OS disk', async () => {
    expect(await scenarios.uefiSingle()).toStrictEqual({
      storageConfig: [
        { grub_device: false, id: 'disk-sda', path: '/dev/sda', preserve: false, type: 'disk', ptable: 'gpt' },
        {
          device: 'disk-sda',
          id: 'partition-0',
          number: 1,
          offset: 1048576,
          size: 1127219200,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
          flag: 'boot',
          grub_device: true,
        },
        { fstype: 'fat32', id: 'format-0', preserve: false, type: 'format', volume: 'partition-0' },
        {
          device: 'disk-sda',
          id: 'partition-1',
          number: 2,
          offset: 1128267776,
          size: 478970454015,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
        },
        {
          fstype: 'ext4',
          id: 'format-1',
          preserve: false,
          type: 'format',
          volume: 'partition-1',
          extra_options: ['-E', 'nodiscard'],
        },
        { device: 'format-1', id: 'mount-1', path: '/', type: 'mount' },
        { device: 'format-0', id: 'mount-0', path: '/boot/efi', type: 'mount' },
      ],
      yamlContent: UEFI_SINGLE_YAML,
      bootMounts: [{ device: 'format-0', id: 'mount-0', path: '/boot/efi', type: 'mount' }],
      efiDisks: ['/dev/sda'],
      grubDisks: [],
      encryptedVolumes: [],
      counters: { partition: 2, format: 2, mount: 2, raid: 0, lvm: 0, lvmPartition: 0, dmCrypt: 0 },
      groups: [{ wipe: true, encrypt: false }],
      keyCalls: 0,
      logs: [
        { level: 'info', message: 'Building storage layout configuration', context: { jobId: 'job-uefi' } },
        { level: 'info', message: 'Generating complete disk layout', context: { jobId: 'job-uefi' } },
        { level: 'info', message: "Configuring OS disk group: ['sda']", context: { jobId: 'job-uefi' } },
        { level: 'debug', message: 'Configuring UEFI boot layout', context: { jobId: 'job-uefi' } },
        { level: 'info', message: 'Complete disk layout generated successfully', context: { jobId: 'job-uefi' } },
        { level: 'info', message: 'Storage layout configuration built successfully', context: { jobId: 'job-uefi' } },
        { level: 'debug', message: `Curtin storage config:\n${UEFI_SINGLE_YAML}`, context: { jobId: 'job-uefi' } },
      ],
    });
  });

  it('lays out a single legacy BIOS OS disk', async () => {
    expect(await scenarios.legacySingle()).toStrictEqual({
      storageConfig: [
        { grub_device: true, id: 'disk-sda', path: '/dev/sda', preserve: false, type: 'disk', ptable: 'gpt' },
        {
          device: 'disk-sda',
          id: 'partition-0',
          number: 1,
          offset: 1048576,
          size: 1048576,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
          flag: 'bios_grub',
        },
        {
          device: 'disk-sda',
          id: 'partition-1',
          number: 2,
          offset: 2097152,
          size: 2147483648,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
        },
        {
          device: 'disk-sda',
          id: 'partition-2',
          number: 3,
          offset: 2149580800,
          size: 477949140991,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
        },
        {
          fstype: 'ext4',
          id: 'format-0',
          preserve: false,
          type: 'format',
          volume: 'partition-1',
          extra_options: ['-E', 'nodiscard'],
        },
        {
          fstype: 'ext4',
          id: 'format-1',
          preserve: false,
          type: 'format',
          volume: 'partition-2',
          extra_options: ['-E', 'nodiscard'],
        },
        { device: 'format-1', id: 'mount-1', path: '/', type: 'mount' },
        { device: 'format-0', id: 'mount-0', path: '/boot', type: 'mount' },
      ],
      yamlContent: LEGACY_SINGLE_YAML,
      bootMounts: [{ device: 'format-0', id: 'mount-0', path: '/boot', type: 'mount' }],
      efiDisks: [],
      grubDisks: ['/dev/sda'],
      encryptedVolumes: [],
      counters: { partition: 3, format: 2, mount: 2, raid: 0, lvm: 0, lvmPartition: 0, dmCrypt: 0 },
      groups: [{ wipe: true, encrypt: false }],
      keyCalls: 0,
      logs: [
        { level: 'info', message: 'Building storage layout configuration', context: { jobId: 'job-legacy' } },
        { level: 'info', message: 'Generating complete disk layout', context: { jobId: 'job-legacy' } },
        { level: 'info', message: "Configuring OS disk group: ['sda']", context: { jobId: 'job-legacy' } },
        { level: 'debug', message: 'Configuring Legacy BIOS boot layout', context: { jobId: 'job-legacy' } },
        { level: 'info', message: 'Complete disk layout generated successfully', context: { jobId: 'job-legacy' } },
        { level: 'info', message: 'Storage layout configuration built successfully', context: { jobId: 'job-legacy' } },
        { level: 'debug', message: `Curtin storage config:\n${LEGACY_SINGLE_YAML}`, context: { jobId: 'job-legacy' } },
      ],
    });
  });

  it('uses only the first disk of a direct UEFI OS group', async () => {
    expect(await scenarios.uefiDirectTwoDisks()).toStrictEqual({
      storageConfig: [
        { grub_device: false, id: 'disk-sda', path: '/dev/sda', preserve: false, type: 'disk', ptable: 'gpt' },
        {
          device: 'disk-sda',
          id: 'partition-0',
          number: 1,
          offset: 1048576,
          size: 1127219200,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
          flag: 'boot',
          grub_device: true,
        },
        { fstype: 'fat32', id: 'format-0', preserve: false, type: 'format', volume: 'partition-0' },
        {
          device: 'disk-sda',
          id: 'partition-1',
          number: 2,
          offset: 1128267776,
          size: 478970454015,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
        },
        {
          fstype: 'ext4',
          id: 'format-1',
          preserve: false,
          type: 'format',
          volume: 'partition-1',
          extra_options: ['-E', 'nodiscard'],
        },
        { device: 'format-1', id: 'mount-1', path: '/', type: 'mount' },
        { device: 'format-0', id: 'mount-0', path: '/boot/efi', type: 'mount' },
      ],
      yamlContent: UEFI_DIRECT_TWO_DISKS_YAML,
      bootMounts: [{ device: 'format-0', id: 'mount-0', path: '/boot/efi', type: 'mount' }],
      efiDisks: ['/dev/sda'],
      grubDisks: [],
      encryptedVolumes: [],
      counters: { partition: 2, format: 2, mount: 2, raid: 0, lvm: 0, lvmPartition: 0, dmCrypt: 0 },
      groups: [{ wipe: true, encrypt: false }],
      keyCalls: 0,
      logs: [
        { level: 'info', message: 'Building storage layout configuration', context: { jobId: 'job-direct2' } },
        { level: 'info', message: 'Generating complete disk layout', context: { jobId: 'job-direct2' } },
        { level: 'info', message: "Configuring OS disk group: ['sda', 'sdb']", context: { jobId: 'job-direct2' } },
        { level: 'debug', message: 'Configuring UEFI boot layout', context: { jobId: 'job-direct2' } },
        { level: 'info', message: 'Complete disk layout generated successfully', context: { jobId: 'job-direct2' } },
        {
          level: 'info',
          message: 'Storage layout configuration built successfully',
          context: { jobId: 'job-direct2' },
        },
        {
          level: 'debug',
          message: `Curtin storage config:\n${UEFI_DIRECT_TWO_DISKS_YAML}`,
          context: { jobId: 'job-direct2' },
        },
      ],
    });
  });

  it('lays out a UEFI OS RAID1', async () => {
    expect(await scenarios.uefiRaid1()).toStrictEqual({
      storageConfig: [
        { grub_device: false, id: 'disk-sda', path: '/dev/sda', preserve: false, type: 'disk', ptable: 'gpt' },
        {
          device: 'disk-sda',
          id: 'partition-0',
          number: 1,
          offset: 1048576,
          size: 1127219200,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
          flag: 'boot',
          grub_device: true,
        },
        { fstype: 'fat32', id: 'format-0', preserve: false, type: 'format', volume: 'partition-0' },
        {
          device: 'disk-sda',
          id: 'partition-1',
          number: 2,
          offset: 1128267776,
          size: 478970454015,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
        },
        { grub_device: false, id: 'disk-sdb', path: '/dev/sdb', preserve: false, type: 'disk', ptable: 'gpt' },
        {
          device: 'disk-sdb',
          id: 'partition-2',
          number: 1,
          offset: 1048576,
          size: 1127219200,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
          flag: 'boot',
          grub_device: true,
        },
        { fstype: 'fat32', id: 'format-1', preserve: false, type: 'format', volume: 'partition-2' },
        {
          device: 'disk-sdb',
          id: 'partition-3',
          number: 2,
          offset: 1128267776,
          size: 478970454015,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
        },
        {
          devices: ['partition-1', 'partition-3'],
          id: 'raid-0',
          name: 'md0',
          raidlevel: 'raid1',
          type: 'raid',
          preserve: false,
          wipe: 'superblock',
        },
        { fstype: 'xfs', id: 'format-2', preserve: false, type: 'format', volume: 'raid-0', extra_options: ['-K'] },
        { device: 'format-2', id: 'mount-2', path: '/', type: 'mount' },
        { device: 'format-0', id: 'mount-0', path: '/boot/efi', type: 'mount' },
        { device: 'format-1', id: 'mount-1', path: '/boot/efi2', type: 'mount' },
      ],
      yamlContent: UEFI_RAID_1_YAML,
      bootMounts: [
        { device: 'format-0', id: 'mount-0', path: '/boot/efi', type: 'mount' },
        { device: 'format-1', id: 'mount-1', path: '/boot/efi2', type: 'mount' },
      ],
      efiDisks: ['/dev/sda', '/dev/sdb'],
      grubDisks: [],
      encryptedVolumes: [],
      counters: { partition: 4, format: 3, mount: 3, raid: 1, lvm: 0, lvmPartition: 0, dmCrypt: 0 },
      groups: [{ wipe: true, encrypt: false }],
      keyCalls: 0,
      logs: [
        { level: 'info', message: 'Building storage layout configuration', context: { jobId: 'job-r1' } },
        { level: 'info', message: 'Generating complete disk layout', context: { jobId: 'job-r1' } },
        { level: 'info', message: "Configuring OS disk group: ['sda', 'sdb']", context: { jobId: 'job-r1' } },
        { level: 'debug', message: 'Configuring UEFI boot layout', context: { jobId: 'job-r1' } },
        { level: 'info', message: 'Complete disk layout generated successfully', context: { jobId: 'job-r1' } },
        { level: 'info', message: 'Storage layout configuration built successfully', context: { jobId: 'job-r1' } },
        { level: 'debug', message: `Curtin storage config:\n${UEFI_RAID_1_YAML}`, context: { jobId: 'job-r1' } },
      ],
    });
  });

  it('lays out a legacy OS RAID1 with a RAID1 /boot', async () => {
    expect(await scenarios.legacyRaid1()).toStrictEqual({
      storageConfig: [
        { grub_device: true, id: 'disk-sda', path: '/dev/sda', preserve: false, type: 'disk', ptable: 'gpt' },
        {
          device: 'disk-sda',
          id: 'partition-0',
          number: 1,
          offset: 1048576,
          size: 1048576,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
          flag: 'bios_grub',
        },
        {
          device: 'disk-sda',
          id: 'partition-1',
          number: 2,
          offset: 2097152,
          size: 2147483648,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
        },
        {
          device: 'disk-sda',
          id: 'partition-2',
          number: 3,
          offset: 2149580800,
          size: 477949140991,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
        },
        { grub_device: true, id: 'disk-sdb', path: '/dev/sdb', preserve: false, type: 'disk', ptable: 'gpt' },
        {
          device: 'disk-sdb',
          id: 'partition-3',
          number: 1,
          offset: 1048576,
          size: 1048576,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
          flag: 'bios_grub',
        },
        {
          device: 'disk-sdb',
          id: 'partition-4',
          number: 2,
          offset: 2097152,
          size: 2147483648,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
        },
        {
          device: 'disk-sdb',
          id: 'partition-5',
          number: 3,
          offset: 2149580800,
          size: 477949140991,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
        },
        {
          devices: ['partition-1', 'partition-4'],
          id: 'raid-0',
          name: 'md0',
          raidlevel: 'raid1',
          type: 'raid',
          preserve: false,
          wipe: 'superblock',
        },
        {
          fstype: 'ext4',
          id: 'format-0',
          preserve: false,
          type: 'format',
          volume: 'raid-0',
          extra_options: ['-E', 'nodiscard'],
        },
        {
          devices: ['partition-2', 'partition-5'],
          id: 'raid-1',
          name: 'md1',
          raidlevel: 'raid1',
          type: 'raid',
          preserve: false,
          wipe: 'superblock',
        },
        {
          fstype: 'ext4',
          id: 'format-1',
          preserve: false,
          type: 'format',
          volume: 'raid-1',
          extra_options: ['-E', 'nodiscard'],
        },
        { device: 'format-1', id: 'mount-1', path: '/', type: 'mount' },
        { device: 'format-0', id: 'mount-0', path: '/boot', type: 'mount' },
      ],
      yamlContent: LEGACY_RAID_1_YAML,
      bootMounts: [{ device: 'format-0', id: 'mount-0', path: '/boot', type: 'mount' }],
      efiDisks: [],
      grubDisks: ['/dev/sda', '/dev/sdb'],
      encryptedVolumes: [],
      counters: { partition: 6, format: 2, mount: 2, raid: 2, lvm: 0, lvmPartition: 0, dmCrypt: 0 },
      groups: [{ wipe: true, encrypt: false }],
      keyCalls: 0,
      logs: [
        { level: 'info', message: 'Building storage layout configuration', context: { jobId: 'job-r1-legacy' } },
        { level: 'info', message: 'Generating complete disk layout', context: { jobId: 'job-r1-legacy' } },
        { level: 'info', message: "Configuring OS disk group: ['sda', 'sdb']", context: { jobId: 'job-r1-legacy' } },
        { level: 'debug', message: 'Configuring Legacy BIOS boot layout', context: { jobId: 'job-r1-legacy' } },
        { level: 'info', message: 'Complete disk layout generated successfully', context: { jobId: 'job-r1-legacy' } },
        {
          level: 'info',
          message: 'Storage layout configuration built successfully',
          context: { jobId: 'job-r1-legacy' },
        },
        {
          level: 'debug',
          message: `Curtin storage config:\n${LEGACY_RAID_1_YAML}`,
          context: { jobId: 'job-r1-legacy' },
        },
      ],
    });
  });

  it('lays out a RAID10 data group and decomposes a nested RAID50', async () => {
    expect(await scenarios.dataRaid10AndNestedRaid50()).toStrictEqual({
      storageConfig: [
        { grub_device: false, id: 'disk-sda', path: '/dev/sda', preserve: false, type: 'disk', ptable: 'gpt' },
        {
          device: 'disk-sda',
          id: 'partition-0',
          number: 1,
          offset: 1048576,
          size: 1127219200,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
          flag: 'boot',
          grub_device: true,
        },
        { fstype: 'fat32', id: 'format-0', preserve: false, type: 'format', volume: 'partition-0' },
        {
          device: 'disk-sda',
          id: 'partition-1',
          number: 2,
          offset: 1128267776,
          size: 478970454015,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
        },
        {
          fstype: 'ext4',
          id: 'format-1',
          preserve: false,
          type: 'format',
          volume: 'partition-1',
          extra_options: ['-E', 'nodiscard'],
        },
        { device: 'format-1', id: 'mount-1', path: '/', type: 'mount' },
        { grub_device: false, id: 'disk-sdb', path: '/dev/sdb', preserve: false, type: 'disk', ptable: 'gpt' },
        { grub_device: false, id: 'disk-sdc', path: '/dev/sdc', preserve: false, type: 'disk', ptable: 'gpt' },
        { grub_device: false, id: 'disk-sdd', path: '/dev/sdd', preserve: false, type: 'disk', ptable: 'gpt' },
        { grub_device: false, id: 'disk-sde', path: '/dev/sde', preserve: false, type: 'disk', ptable: 'gpt' },
        {
          devices: ['disk-sdb', 'disk-sdc', 'disk-sdd', 'disk-sde'],
          id: 'raid-0',
          name: 'md0',
          raidlevel: 'raid10',
          type: 'raid',
          preserve: false,
          wipe: 'superblock',
        },
        { fstype: 'xfs', id: 'format-2', preserve: false, type: 'format', volume: 'raid-0', extra_options: ['-K'] },
        { device: 'format-2', id: 'mount-2', path: '/data10', type: 'mount', options: 'nofail,defaults' },
        { grub_device: false, id: 'disk-sdf', path: '/dev/sdf', preserve: false, type: 'disk', ptable: 'gpt' },
        { grub_device: false, id: 'disk-sdg', path: '/dev/sdg', preserve: false, type: 'disk', ptable: 'gpt' },
        { grub_device: false, id: 'disk-sdh', path: '/dev/sdh', preserve: false, type: 'disk', ptable: 'gpt' },
        { grub_device: false, id: 'disk-sdi', path: '/dev/sdi', preserve: false, type: 'disk', ptable: 'gpt' },
        { grub_device: false, id: 'disk-sdj', path: '/dev/sdj', preserve: false, type: 'disk', ptable: 'gpt' },
        { grub_device: false, id: 'disk-sdk', path: '/dev/sdk', preserve: false, type: 'disk', ptable: 'gpt' },
        {
          devices: ['disk-sdf', 'disk-sdg', 'disk-sdh'],
          id: 'raid-1',
          name: 'md1',
          raidlevel: 'raid5',
          type: 'raid',
          preserve: false,
          wipe: 'superblock',
        },
        {
          devices: ['disk-sdi', 'disk-sdj', 'disk-sdk'],
          id: 'raid-2',
          name: 'md2',
          raidlevel: 'raid5',
          type: 'raid',
          preserve: false,
          wipe: 'superblock',
        },
        {
          devices: ['raid-1', 'raid-2'],
          id: 'raid-3',
          name: 'md3',
          raidlevel: 'raid0',
          type: 'raid',
          preserve: false,
          wipe: 'superblock',
        },
        { fstype: 'btrfs', id: 'format-3', preserve: false, type: 'format', volume: 'raid-3' },
        { device: 'format-3', id: 'mount-3', path: '/data50', type: 'mount', options: 'nofail,defaults' },
        { device: 'format-0', id: 'mount-0', path: '/boot/efi', type: 'mount' },
      ],
      yamlContent: DATA_RAID_10AND_NESTED_RAID_50_YAML,
      bootMounts: [{ device: 'format-0', id: 'mount-0', path: '/boot/efi', type: 'mount' }],
      efiDisks: ['/dev/sda'],
      grubDisks: [],
      encryptedVolumes: [],
      counters: { partition: 2, format: 4, mount: 4, raid: 4, lvm: 0, lvmPartition: 0, dmCrypt: 0 },
      groups: [
        { wipe: true, encrypt: false },
        { wipe: true, encrypt: false },
        { wipe: true, encrypt: false },
      ],
      keyCalls: 0,
      logs: [
        { level: 'info', message: 'Building storage layout configuration', context: { jobId: 'job-nested' } },
        { level: 'info', message: 'Generating complete disk layout', context: { jobId: 'job-nested' } },
        { level: 'info', message: "Configuring OS disk group: ['sda']", context: { jobId: 'job-nested' } },
        { level: 'debug', message: 'Configuring UEFI boot layout', context: { jobId: 'job-nested' } },
        {
          level: 'info',
          message: "Configuring data disk group: ['sdb', 'sdc', 'sdd', 'sde'] -> /data10",
          context: { jobId: 'job-nested' },
        },
        {
          level: 'info',
          message: "Configuring data disk group: ['sdf', 'sdg', 'sdh', 'sdi', 'sdj', 'sdk'] -> /data50",
          context: { jobId: 'job-nested' },
        },
        { level: 'info', message: 'Complete disk layout generated successfully', context: { jobId: 'job-nested' } },
        { level: 'info', message: 'Storage layout configuration built successfully', context: { jobId: 'job-nested' } },
        {
          level: 'debug',
          message: `Curtin storage config:\n${DATA_RAID_10AND_NESTED_RAID_50_YAML}`,
          context: { jobId: 'job-nested' },
        },
      ],
    });
  });

  it('lays out LVM for the OS and a data group', async () => {
    expect(await scenarios.lvm()).toStrictEqual({
      storageConfig: [
        { grub_device: false, id: 'disk-sda', path: '/dev/sda', preserve: false, type: 'disk', ptable: 'gpt' },
        {
          device: 'disk-sda',
          id: 'partition-0',
          number: 1,
          offset: 1048576,
          size: 1127219200,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
          flag: 'boot',
          grub_device: true,
        },
        { fstype: 'fat32', id: 'format-0', preserve: false, type: 'format', volume: 'partition-0' },
        {
          device: 'disk-sda',
          id: 'partition-1',
          number: 2,
          offset: 1128267776,
          size: 478970454015,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
        },
        { grub_device: false, id: 'disk-sdb', path: '/dev/sdb', preserve: false, type: 'disk', ptable: 'gpt' },
        {
          device: 'disk-sdb',
          id: 'partition-2',
          number: 1,
          offset: 1048576,
          size: 1127219200,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
          flag: 'boot',
          grub_device: true,
        },
        { fstype: 'fat32', id: 'format-1', preserve: false, type: 'format', volume: 'partition-2' },
        {
          device: 'disk-sdb',
          id: 'partition-3',
          number: 2,
          offset: 1128267776,
          size: 478970454015,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
        },
        {
          devices: ['partition-1', 'partition-3'],
          id: 'lvm_volgroup-0',
          name: 'vg0',
          type: 'lvm_volgroup',
          preserve: false,
          wipe: 'superblock',
        },
        {
          id: 'lvm_partition-0',
          name: 'lv-0',
          type: 'lvm_partition',
          volgroup: 'lvm_volgroup-0',
          preserve: false,
          wipe: 'superblock',
        },
        {
          fstype: 'ext4',
          id: 'format-2',
          preserve: false,
          type: 'format',
          volume: 'lvm_partition-0',
          extra_options: ['-E', 'nodiscard'],
        },
        { device: 'format-2', id: 'mount-2', path: '/', type: 'mount' },
        { grub_device: false, id: 'disk-sdc', path: '/dev/sdc', preserve: false, type: 'disk', ptable: 'gpt' },
        { grub_device: false, id: 'disk-sdd', path: '/dev/sdd', preserve: false, type: 'disk', ptable: 'gpt' },
        {
          devices: ['disk-sdc', 'disk-sdd'],
          id: 'lvm_volgroup-1',
          name: 'vg1',
          type: 'lvm_volgroup',
          preserve: false,
          wipe: 'superblock',
        },
        {
          id: 'lvm_partition-1',
          name: 'lv-1',
          type: 'lvm_partition',
          volgroup: 'lvm_volgroup-1',
          preserve: false,
          wipe: 'superblock',
        },
        {
          fstype: 'xfs',
          id: 'format-3',
          preserve: false,
          type: 'format',
          volume: 'lvm_partition-1',
          extra_options: ['-K'],
        },
        { device: 'format-3', id: 'mount-3', path: '/data', type: 'mount', options: 'nofail,defaults' },
        { device: 'format-0', id: 'mount-0', path: '/boot/efi', type: 'mount' },
        { device: 'format-1', id: 'mount-1', path: '/boot/efi2', type: 'mount' },
      ],
      yamlContent: LVM_YAML,
      bootMounts: [
        { device: 'format-0', id: 'mount-0', path: '/boot/efi', type: 'mount' },
        { device: 'format-1', id: 'mount-1', path: '/boot/efi2', type: 'mount' },
      ],
      efiDisks: ['/dev/sda', '/dev/sdb'],
      grubDisks: [],
      encryptedVolumes: [],
      counters: { partition: 4, format: 4, mount: 4, raid: 0, lvm: 2, lvmPartition: 2, dmCrypt: 0 },
      groups: [
        { wipe: true, encrypt: false },
        { wipe: true, encrypt: false },
      ],
      keyCalls: 0,
      logs: [
        { level: 'info', message: 'Building storage layout configuration', context: { jobId: 'job-lvm' } },
        { level: 'info', message: 'Generating complete disk layout', context: { jobId: 'job-lvm' } },
        { level: 'info', message: "Configuring OS disk group: ['sda', 'sdb']", context: { jobId: 'job-lvm' } },
        { level: 'debug', message: 'Configuring UEFI boot layout', context: { jobId: 'job-lvm' } },
        {
          level: 'info',
          message: "Configuring data disk group: ['sdc', 'sdd'] -> /data",
          context: { jobId: 'job-lvm' },
        },
        { level: 'info', message: 'Complete disk layout generated successfully', context: { jobId: 'job-lvm' } },
        { level: 'info', message: 'Storage layout configuration built successfully', context: { jobId: 'job-lvm' } },
        { level: 'debug', message: `Curtin storage config:\n${LVM_YAML}`, context: { jobId: 'job-lvm' } },
      ],
    });
  });

  it('wraps encrypted data volumes in dm_crypt and ignores encryption on restricted mountpoints', async () => {
    expect(await scenarios.encrypted()).toStrictEqual({
      storageConfig: [
        { grub_device: false, id: 'disk-sda', path: '/dev/sda', preserve: false, type: 'disk', ptable: 'gpt' },
        {
          device: 'disk-sda',
          id: 'partition-0',
          number: 1,
          offset: 1048576,
          size: 1127219200,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
          flag: 'boot',
          grub_device: true,
        },
        { fstype: 'fat32', id: 'format-0', preserve: false, type: 'format', volume: 'partition-0' },
        {
          device: 'disk-sda',
          id: 'partition-1',
          number: 2,
          offset: 1128267776,
          size: 478970454015,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
        },
        {
          fstype: 'ext4',
          id: 'format-1',
          preserve: false,
          type: 'format',
          volume: 'partition-1',
          extra_options: ['-E', 'nodiscard'],
        },
        { device: 'format-1', id: 'mount-1', path: '/', type: 'mount' },
        { grub_device: false, id: 'disk-sdb', path: '/dev/sdb', preserve: false, type: 'disk', ptable: 'gpt' },
        {
          id: 'dm_crypt-0',
          type: 'dm_crypt',
          dm_name: 'crypt-0',
          volume: 'disk-sdb',
          key: 'luks-key-1',
          preserve: false,
        },
        {
          fstype: 'ext4',
          id: 'format-2',
          preserve: false,
          type: 'format',
          volume: 'dm_crypt-0',
          extra_options: ['-E', 'nodiscard'],
        },
        { device: 'format-2', id: 'mount-2', path: '/data', type: 'mount', options: 'nofail,defaults' },
        { grub_device: false, id: 'disk-sdc', path: '/dev/sdc', preserve: false, type: 'disk', ptable: 'gpt' },
        { grub_device: false, id: 'disk-sdd', path: '/dev/sdd', preserve: false, type: 'disk', ptable: 'gpt' },
        {
          devices: ['disk-sdc', 'disk-sdd'],
          id: 'raid-0',
          name: 'md0',
          raidlevel: 'raid1',
          type: 'raid',
          preserve: false,
          wipe: 'superblock',
        },
        {
          id: 'dm_crypt-1',
          type: 'dm_crypt',
          dm_name: 'crypt-1',
          volume: 'raid-0',
          key: 'luks-key-2',
          preserve: false,
        },
        { fstype: 'xfs', id: 'format-3', preserve: false, type: 'format', volume: 'dm_crypt-1', extra_options: ['-K'] },
        { device: 'format-3', id: 'mount-3', path: '/srv/raid', type: 'mount', options: 'nofail,defaults' },
        { grub_device: false, id: 'disk-sde', path: '/dev/sde', preserve: false, type: 'disk', ptable: 'gpt' },
        {
          devices: ['disk-sde'],
          id: 'lvm_volgroup-0',
          name: 'vg0',
          type: 'lvm_volgroup',
          preserve: false,
          wipe: 'superblock',
        },
        {
          id: 'lvm_partition-0',
          name: 'lv-0',
          type: 'lvm_partition',
          volgroup: 'lvm_volgroup-0',
          preserve: false,
          wipe: 'superblock',
        },
        {
          id: 'dm_crypt-2',
          type: 'dm_crypt',
          dm_name: 'crypt-2',
          volume: 'lvm_partition-0',
          key: 'luks-key-3',
          preserve: false,
        },
        {
          fstype: 'ext4',
          id: 'format-4',
          preserve: false,
          type: 'format',
          volume: 'dm_crypt-2',
          extra_options: ['-E', 'nodiscard'],
        },
        { device: 'format-4', id: 'mount-4', path: '/mnt/vol/', type: 'mount', options: 'nofail,defaults' },
        { grub_device: false, id: 'disk-sdf', path: '/dev/sdf', preserve: false, type: 'disk', ptable: 'gpt' },
        {
          fstype: 'ext4',
          id: 'format-5',
          preserve: false,
          type: 'format',
          volume: 'disk-sdf',
          extra_options: ['-E', 'nodiscard'],
        },
        { device: 'format-5', id: 'mount-5', path: '/home', type: 'mount', options: 'nofail,defaults' },
        { device: 'format-0', id: 'mount-0', path: '/boot/efi', type: 'mount' },
      ],
      yamlContent: ENCRYPTED_YAML,
      bootMounts: [{ device: 'format-0', id: 'mount-0', path: '/boot/efi', type: 'mount' }],
      efiDisks: ['/dev/sda'],
      grubDisks: [],
      encryptedVolumes: [
        { device: '/dev/sdb', mapper: 'crypt-0', mountpoint: '/data', fs_type: 'ext4', label: 'data' },
        { device: '/dev/md0', mapper: 'crypt-1', mountpoint: '/srv/raid', fs_type: 'xfs', label: 'srv-raid' },
        { device: '/dev/vg0/lv-0', mapper: 'crypt-2', mountpoint: '/mnt/vol/', fs_type: 'ext4', label: 'mnt-vol' },
      ],
      counters: { partition: 2, format: 6, mount: 6, raid: 1, lvm: 1, lvmPartition: 1, dmCrypt: 3 },
      groups: [
        { wipe: true, encrypt: false },
        { wipe: true, encrypt: true },
        { wipe: true, encrypt: true },
        { wipe: true, encrypt: true },
        { wipe: true, encrypt: false },
      ],
      keyCalls: 3,
      logs: [
        { level: 'info', message: 'Building storage layout configuration', context: { jobId: 'job-luks' } },
        { level: 'info', message: 'Generating complete disk layout', context: { jobId: 'job-luks' } },
        { level: 'info', message: "Configuring OS disk group: ['sda']", context: { jobId: 'job-luks' } },
        {
          level: 'warning',
          message:
            'Ignoring encrypt=True on OS disk group (mountpoint=/), LUKS encryption is only supported on data disks',
          context: { jobId: 'job-luks' },
        },
        { level: 'debug', message: 'Configuring UEFI boot layout', context: { jobId: 'job-luks' } },
        { level: 'info', message: "Configuring data disk group: ['sdb'] -> /data", context: { jobId: 'job-luks' } },
        {
          level: 'info',
          message: 'LUKS encryption enabled for /data: dm_name=crypt-0, wrapping volume=disk-sdb',
          context: { jobId: 'job-luks' },
        },
        {
          level: 'info',
          message: "Configuring data disk group: ['sdc', 'sdd'] -> /srv/raid",
          context: { jobId: 'job-luks' },
        },
        {
          level: 'info',
          message: 'LUKS encryption enabled for /srv/raid: dm_name=crypt-1, wrapping volume=raid-0',
          context: { jobId: 'job-luks' },
        },
        { level: 'info', message: "Configuring data disk group: ['sde'] -> /mnt/vol/", context: { jobId: 'job-luks' } },
        {
          level: 'info',
          message: 'LUKS encryption enabled for /mnt/vol/: dm_name=crypt-2, wrapping volume=lvm_partition-0',
          context: { jobId: 'job-luks' },
        },
        { level: 'info', message: "Configuring data disk group: ['sdf'] -> /home", context: { jobId: 'job-luks' } },
        {
          level: 'warning',
          message:
            'Ignoring encrypt=True on /home — encryption requires manual unlock via SSH, which is not possible for this mountpoint',
          context: { jobId: 'job-luks' },
        },
        { level: 'info', message: 'Complete disk layout generated successfully', context: { jobId: 'job-luks' } },
        { level: 'info', message: 'Storage layout configuration built successfully', context: { jobId: 'job-luks' } },
        {
          level: 'debug',
          message: `Curtin storage config:
storage:
  version: 2
  config:
  - grub_device: false
    id: disk-sda
    path: /dev/sda
    preserve: false
    type: disk
    ptable: gpt
  - device: disk-sda
    id: partition-0
    number: 1
    offset: 1048576
    size: 1127219200
    type: partition
    preserve: false
    wipe: superblock
    flag: boot
    grub_device: true
  - fstype: fat32
    id: format-0
    preserve: false
    type: format
    volume: partition-0
  - device: disk-sda
    id: partition-1
    number: 2
    offset: 1128267776
    size: 478970454015
    type: partition
    preserve: false
    wipe: superblock
  - fstype: ext4
    id: format-1
    preserve: false
    type: format
    volume: partition-1
    extra_options:
    - '-E'
    - nodiscard
  - device: format-1
    id: mount-1
    path: /
    type: mount
  - grub_device: false
    id: disk-sdb
    path: /dev/sdb
    preserve: false
    type: disk
    ptable: gpt
  - id: dm_crypt-0
    type: dm_crypt
    dm_name: crypt-0
    volume: disk-sdb
    key: <redacted>
    preserve: false
  - fstype: ext4
    id: format-2
    preserve: false
    type: format
    volume: dm_crypt-0
    extra_options:
    - '-E'
    - nodiscard
  - device: format-2
    id: mount-2
    path: /data
    type: mount
    options: nofail,defaults
  - grub_device: false
    id: disk-sdc
    path: /dev/sdc
    preserve: false
    type: disk
    ptable: gpt
  - grub_device: false
    id: disk-sdd
    path: /dev/sdd
    preserve: false
    type: disk
    ptable: gpt
  - devices:
    - disk-sdc
    - disk-sdd
    id: raid-0
    name: md0
    raidlevel: raid1
    type: raid
    preserve: false
    wipe: superblock
  - id: dm_crypt-1
    type: dm_crypt
    dm_name: crypt-1
    volume: raid-0
    key: <redacted>
    preserve: false
  - fstype: xfs
    id: format-3
    preserve: false
    type: format
    volume: dm_crypt-1
    extra_options:
    - '-K'
  - device: format-3
    id: mount-3
    path: /srv/raid
    type: mount
    options: nofail,defaults
  - grub_device: false
    id: disk-sde
    path: /dev/sde
    preserve: false
    type: disk
    ptable: gpt
  - devices:
    - disk-sde
    id: lvm_volgroup-0
    name: vg0
    type: lvm_volgroup
    preserve: false
    wipe: superblock
  - id: lvm_partition-0
    name: lv-0
    type: lvm_partition
    volgroup: lvm_volgroup-0
    preserve: false
    wipe: superblock
  - id: dm_crypt-2
    type: dm_crypt
    dm_name: crypt-2
    volume: lvm_partition-0
    key: <redacted>
    preserve: false
  - fstype: ext4
    id: format-4
    preserve: false
    type: format
    volume: dm_crypt-2
    extra_options:
    - '-E'
    - nodiscard
  - device: format-4
    id: mount-4
    path: /mnt/vol/
    type: mount
    options: nofail,defaults
  - grub_device: false
    id: disk-sdf
    path: /dev/sdf
    preserve: false
    type: disk
    ptable: gpt
  - fstype: ext4
    id: format-5
    preserve: false
    type: format
    volume: disk-sdf
    extra_options:
    - '-E'
    - nodiscard
  - device: format-5
    id: mount-5
    path: /home
    type: mount
    options: nofail,defaults
  - device: format-0
    id: mount-0
    path: /boot/efi
    type: mount
`,
          context: { jobId: 'job-luks' },
        },
      ],
    });
  });

  it('excludes preserved data groups and forces the OS group to wipe', async () => {
    expect(await scenarios.preserve()).toStrictEqual({
      storageConfig: [
        { grub_device: true, id: 'disk-sda', path: '/dev/sda', preserve: false, type: 'disk', ptable: 'gpt' },
        {
          device: 'disk-sda',
          id: 'partition-0',
          number: 1,
          offset: 1048576,
          size: 1048576,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
          flag: 'bios_grub',
        },
        {
          device: 'disk-sda',
          id: 'partition-1',
          number: 2,
          offset: 2097152,
          size: 2147483648,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
        },
        {
          device: 'disk-sda',
          id: 'partition-2',
          number: 3,
          offset: 2149580800,
          size: 477949140991,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
        },
        {
          fstype: 'ext4',
          id: 'format-0',
          preserve: false,
          type: 'format',
          volume: 'partition-1',
          extra_options: ['-E', 'nodiscard'],
        },
        {
          fstype: 'ext4',
          id: 'format-1',
          preserve: false,
          type: 'format',
          volume: 'partition-2',
          extra_options: ['-E', 'nodiscard'],
        },
        { device: 'format-1', id: 'mount-1', path: '/', type: 'mount' },
        { grub_device: false, id: 'disk-sdd', path: '/dev/sdd', preserve: false, type: 'disk', ptable: 'gpt' },
        {
          fstype: 'ext4',
          id: 'format-2',
          preserve: false,
          type: 'format',
          volume: 'disk-sdd',
          extra_options: ['-E', 'nodiscard'],
        },
        { device: 'format-2', id: 'mount-2', path: '/data', type: 'mount', options: 'nofail,defaults' },
        { device: 'format-0', id: 'mount-0', path: '/boot', type: 'mount' },
      ],
      yamlContent: PRESERVE_YAML,
      bootMounts: [{ device: 'format-0', id: 'mount-0', path: '/boot', type: 'mount' }],
      efiDisks: [],
      grubDisks: ['/dev/sda'],
      encryptedVolumes: [],
      counters: { partition: 3, format: 3, mount: 3, raid: 0, lvm: 0, lvmPartition: 0, dmCrypt: 0 },
      groups: [
        { wipe: true, encrypt: false },
        { wipe: false, encrypt: false },
        { wipe: false, encrypt: false },
        { wipe: true, encrypt: false },
      ],
      keyCalls: 0,
      logs: [
        { level: 'info', message: 'Building storage layout configuration', context: { jobId: 'job-preserve' } },
        { level: 'info', message: 'Generating complete disk layout', context: { jobId: 'job-preserve' } },
        { level: 'info', message: "Configuring OS disk group: ['sda']", context: { jobId: 'job-preserve' } },
        { level: 'debug', message: 'Configuring Legacy BIOS boot layout', context: { jobId: 'job-preserve' } },
        {
          level: 'info',
          message: "PRESERVING disk group: ['sdb'] (mountpoint: /keep) - excluded from curtin config",
          context: { jobId: 'job-preserve' },
        },
        {
          level: 'info',
          message: "PRESERVING disk group: ['sdc'] (mountpoint: /keep-null) - excluded from curtin config",
          context: { jobId: 'job-preserve' },
        },
        { level: 'info', message: "Configuring data disk group: ['sdd'] -> /data", context: { jobId: 'job-preserve' } },
        { level: 'info', message: 'Complete disk layout generated successfully', context: { jobId: 'job-preserve' } },
        {
          level: 'info',
          message: 'Storage layout configuration built successfully',
          context: { jobId: 'job-preserve' },
        },
        { level: 'debug', message: `Curtin storage config:\n${PRESERVE_YAML}`, context: { jobId: 'job-preserve' } },
      ],
    });
  });

  it('sizes UEFI root and data partitions to an explicit size', async () => {
    expect(await scenarios.explicitSize()).toStrictEqual({
      storageConfig: [
        { grub_device: false, id: 'disk-sda', path: '/dev/sda', preserve: false, type: 'disk', ptable: 'gpt' },
        {
          device: 'disk-sda',
          id: 'partition-0',
          number: 1,
          offset: 1048576,
          size: 1127219200,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
          flag: 'boot',
          grub_device: true,
        },
        { fstype: 'fat32', id: 'format-0', preserve: false, type: 'format', volume: 'partition-0' },
        {
          device: 'disk-sda',
          id: 'partition-1',
          number: 2,
          offset: 1128267776,
          size: 200000000000,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
        },
        { grub_device: false, id: 'disk-sdb', path: '/dev/sdb', preserve: false, type: 'disk', ptable: 'gpt' },
        {
          device: 'disk-sdb',
          id: 'partition-2',
          number: 1,
          offset: 1048576,
          size: 1127219200,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
          flag: 'boot',
          grub_device: true,
        },
        { fstype: 'fat32', id: 'format-1', preserve: false, type: 'format', volume: 'partition-2' },
        {
          device: 'disk-sdb',
          id: 'partition-3',
          number: 2,
          offset: 1128267776,
          size: 200000000000,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
        },
        {
          devices: ['partition-1', 'partition-3'],
          id: 'raid-0',
          name: 'md0',
          raidlevel: 'raid1',
          type: 'raid',
          preserve: false,
          wipe: 'superblock',
        },
        {
          fstype: 'ext4',
          id: 'format-2',
          preserve: false,
          type: 'format',
          volume: 'raid-0',
          extra_options: ['-E', 'nodiscard'],
        },
        { device: 'format-2', id: 'mount-2', path: '/', type: 'mount' },
        { grub_device: false, id: 'disk-sdc', path: '/dev/sdc', preserve: false, type: 'disk', ptable: 'gpt' },
        {
          device: 'disk-sdc',
          id: 'partition-4',
          number: 1,
          offset: 1048576,
          size: 50000000001,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
        },
        { grub_device: false, id: 'disk-sdd', path: '/dev/sdd', preserve: false, type: 'disk', ptable: 'gpt' },
        {
          device: 'disk-sdd',
          id: 'partition-5',
          number: 1,
          offset: 1048576,
          size: 50000000001,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
        },
        {
          devices: ['partition-4', 'partition-5'],
          id: 'raid-1',
          name: 'md1',
          raidlevel: 'raid0',
          type: 'raid',
          preserve: false,
          wipe: 'superblock',
        },
        {
          fstype: 'ext4',
          id: 'format-3',
          preserve: false,
          type: 'format',
          volume: 'raid-1',
          extra_options: ['-E', 'nodiscard'],
        },
        { device: 'format-3', id: 'mount-3', path: '/data', type: 'mount', options: 'nofail,defaults' },
        { grub_device: false, id: 'disk-sde', path: '/dev/sde', preserve: false, type: 'disk', ptable: 'gpt' },
        {
          device: 'disk-sde',
          id: 'partition-6',
          number: 1,
          offset: 1048576,
          size: 50000000000,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
        },
        {
          fstype: 'xfs',
          id: 'format-4',
          preserve: false,
          type: 'format',
          volume: 'partition-6',
          extra_options: ['-K'],
        },
        { device: 'format-4', id: 'mount-4', path: '/scratch', type: 'mount', options: 'nofail,defaults' },
        { device: 'format-0', id: 'mount-0', path: '/boot/efi', type: 'mount' },
        { device: 'format-1', id: 'mount-1', path: '/boot/efi2', type: 'mount' },
      ],
      yamlContent: EXPLICIT_SIZE_YAML,
      bootMounts: [
        { device: 'format-0', id: 'mount-0', path: '/boot/efi', type: 'mount' },
        { device: 'format-1', id: 'mount-1', path: '/boot/efi2', type: 'mount' },
      ],
      efiDisks: ['/dev/sda', '/dev/sdb'],
      grubDisks: [],
      encryptedVolumes: [],
      counters: { partition: 7, format: 5, mount: 5, raid: 2, lvm: 0, lvmPartition: 0, dmCrypt: 0 },
      groups: [
        { wipe: true, encrypt: false },
        { wipe: true, encrypt: false },
        { wipe: true, encrypt: false },
      ],
      keyCalls: 0,
      logs: [
        { level: 'info', message: 'Building storage layout configuration', context: { jobId: 'job-size' } },
        { level: 'info', message: 'Generating complete disk layout', context: { jobId: 'job-size' } },
        { level: 'info', message: "Configuring OS disk group: ['sda', 'sdb']", context: { jobId: 'job-size' } },
        { level: 'debug', message: 'Configuring UEFI boot layout', context: { jobId: 'job-size' } },
        {
          level: 'info',
          message: "Configuring data disk group: ['sdc', 'sdd'] -> /data",
          context: { jobId: 'job-size' },
        },
        { level: 'info', message: "Configuring data disk group: ['sde'] -> /scratch", context: { jobId: 'job-size' } },
        { level: 'info', message: 'Complete disk layout generated successfully', context: { jobId: 'job-size' } },
        { level: 'info', message: 'Storage layout configuration built successfully', context: { jobId: 'job-size' } },
        { level: 'debug', message: `Curtin storage config:\n${EXPLICIT_SIZE_YAML}`, context: { jobId: 'job-size' } },
      ],
    });
  });

  it('sizes a legacy root partition to an explicit size', async () => {
    expect(await scenarios.legacyExplicitSize()).toStrictEqual({
      storageConfig: [
        { grub_device: true, id: 'disk-sda', path: '/dev/sda', preserve: false, type: 'disk', ptable: 'gpt' },
        {
          device: 'disk-sda',
          id: 'partition-0',
          number: 1,
          offset: 1048576,
          size: 1048576,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
          flag: 'bios_grub',
        },
        {
          device: 'disk-sda',
          id: 'partition-1',
          number: 2,
          offset: 2097152,
          size: 2147483648,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
        },
        {
          device: 'disk-sda',
          id: 'partition-2',
          number: 3,
          offset: 2149580800,
          size: 20000000000,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
        },
        {
          fstype: 'ext4',
          id: 'format-0',
          preserve: false,
          type: 'format',
          volume: 'partition-1',
          extra_options: ['-E', 'nodiscard'],
        },
        {
          fstype: 'ext4',
          id: 'format-1',
          preserve: false,
          type: 'format',
          volume: 'partition-2',
          extra_options: ['-E', 'nodiscard'],
        },
        { device: 'format-1', id: 'mount-1', path: '/', type: 'mount' },
        { device: 'format-0', id: 'mount-0', path: '/boot', type: 'mount' },
      ],
      yamlContent: LEGACY_EXPLICIT_SIZE_YAML,
      bootMounts: [{ device: 'format-0', id: 'mount-0', path: '/boot', type: 'mount' }],
      efiDisks: [],
      grubDisks: ['/dev/sda'],
      encryptedVolumes: [],
      counters: { partition: 3, format: 2, mount: 2, raid: 0, lvm: 0, lvmPartition: 0, dmCrypt: 0 },
      groups: [{ wipe: true, encrypt: false }],
      keyCalls: 0,
      logs: [
        { level: 'info', message: 'Building storage layout configuration', context: { jobId: 'job-size-legacy' } },
        { level: 'info', message: 'Generating complete disk layout', context: { jobId: 'job-size-legacy' } },
        { level: 'info', message: "Configuring OS disk group: ['sda']", context: { jobId: 'job-size-legacy' } },
        { level: 'debug', message: 'Configuring Legacy BIOS boot layout', context: { jobId: 'job-size-legacy' } },
        {
          level: 'info',
          message: 'Complete disk layout generated successfully',
          context: { jobId: 'job-size-legacy' },
        },
        {
          level: 'info',
          message: 'Storage layout configuration built successfully',
          context: { jobId: 'job-size-legacy' },
        },
        {
          level: 'debug',
          message: `Curtin storage config:\n${LEGACY_EXPLICIT_SIZE_YAML}`,
          context: { jobId: 'job-size-legacy' },
        },
      ],
    });
  });

  it('accepts string disk sizes with underscores and whitespace', async () => {
    expect(await scenarios.stringSizes()).toStrictEqual({
      storageConfig: [
        { grub_device: false, id: 'disk-sda', path: '/dev/sda', preserve: false, type: 'disk', ptable: 'gpt' },
        {
          device: 'disk-sda',
          id: 'partition-0',
          number: 1,
          offset: 1048576,
          size: 1127219200,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
          flag: 'boot',
          grub_device: true,
        },
        { fstype: 'fat32', id: 'format-0', preserve: false, type: 'format', volume: 'partition-0' },
        {
          device: 'disk-sda',
          id: 'partition-1',
          number: 2,
          offset: 1128267776,
          size: 478970454015,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
        },
        {
          fstype: 'ext4',
          id: 'format-1',
          preserve: false,
          type: 'format',
          volume: 'partition-1',
          extra_options: ['-E', 'nodiscard'],
        },
        { device: 'format-1', id: 'mount-1', path: '/', type: 'mount' },
        { grub_device: false, id: 'disk-sdb', path: '/dev/sdb', preserve: false, type: 'disk', ptable: 'gpt' },
        {
          device: 'disk-sdb',
          id: 'partition-2',
          number: 1,
          offset: 1048576,
          size: 10000000000,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
        },
        {
          devices: ['partition-2'],
          id: 'lvm_volgroup-0',
          name: 'vg0',
          type: 'lvm_volgroup',
          preserve: false,
          wipe: 'superblock',
        },
        {
          id: 'lvm_partition-0',
          name: 'lv-0',
          type: 'lvm_partition',
          volgroup: 'lvm_volgroup-0',
          preserve: false,
          wipe: 'superblock',
        },
        {
          fstype: 'ext4',
          id: 'format-2',
          preserve: false,
          type: 'format',
          volume: 'lvm_partition-0',
          extra_options: ['-E', 'nodiscard'],
        },
        { device: 'format-2', id: 'mount-2', path: '/data', type: 'mount', options: 'nofail,defaults' },
        { device: 'format-0', id: 'mount-0', path: '/boot/efi', type: 'mount' },
      ],
      yamlContent: STRING_SIZES_YAML,
      bootMounts: [{ device: 'format-0', id: 'mount-0', path: '/boot/efi', type: 'mount' }],
      efiDisks: ['/dev/sda'],
      grubDisks: [],
      encryptedVolumes: [],
      counters: { partition: 3, format: 3, mount: 3, raid: 0, lvm: 1, lvmPartition: 1, dmCrypt: 0 },
      groups: [
        { wipe: true, encrypt: false },
        { wipe: true, encrypt: false },
      ],
      keyCalls: 0,
      logs: [
        { level: 'info', message: 'Building storage layout configuration', context: { jobId: 'job-strings' } },
        { level: 'info', message: 'Generating complete disk layout', context: { jobId: 'job-strings' } },
        { level: 'info', message: "Configuring OS disk group: ['sda']", context: { jobId: 'job-strings' } },
        { level: 'debug', message: 'Configuring UEFI boot layout', context: { jobId: 'job-strings' } },
        { level: 'info', message: "Configuring data disk group: ['sdb'] -> /data", context: { jobId: 'job-strings' } },
        { level: 'info', message: 'Complete disk layout generated successfully', context: { jobId: 'job-strings' } },
        {
          level: 'info',
          message: 'Storage layout configuration built successfully',
          context: { jobId: 'job-strings' },
        },
        { level: 'debug', message: `Curtin storage config:\n${STRING_SIZES_YAML}`, context: { jobId: 'job-strings' } },
      ],
    });
  });

  it('accepts a signed string disk size on a legacy layout', async () => {
    expect(await scenarios.legacyStringSize()).toStrictEqual({
      storageConfig: [
        { grub_device: true, id: 'disk-sda', path: '/dev/sda', preserve: false, type: 'disk', ptable: 'gpt' },
        {
          device: 'disk-sda',
          id: 'partition-0',
          number: 1,
          offset: 1048576,
          size: 1048576,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
          flag: 'bios_grub',
        },
        {
          device: 'disk-sda',
          id: 'partition-1',
          number: 2,
          offset: 2097152,
          size: 2147483648,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
        },
        {
          device: 'disk-sda',
          id: 'partition-2',
          number: 3,
          offset: 2149580800,
          size: 237897150463,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
        },
        {
          fstype: 'ext4',
          id: 'format-0',
          preserve: false,
          type: 'format',
          volume: 'partition-1',
          extra_options: ['-E', 'nodiscard'],
        },
        {
          fstype: 'ext4',
          id: 'format-1',
          preserve: false,
          type: 'format',
          volume: 'partition-2',
          extra_options: ['-E', 'nodiscard'],
        },
        { device: 'format-1', id: 'mount-1', path: '/', type: 'mount' },
        { device: 'format-0', id: 'mount-0', path: '/boot', type: 'mount' },
      ],
      yamlContent: LEGACY_STRING_SIZE_YAML,
      bootMounts: [{ device: 'format-0', id: 'mount-0', path: '/boot', type: 'mount' }],
      efiDisks: [],
      grubDisks: ['/dev/sda'],
      encryptedVolumes: [],
      counters: { partition: 3, format: 2, mount: 2, raid: 0, lvm: 0, lvmPartition: 0, dmCrypt: 0 },
      groups: [{ wipe: true, encrypt: false }],
      keyCalls: 0,
      logs: [
        { level: 'info', message: 'Building storage layout configuration', context: { jobId: 'job-strings-legacy' } },
        { level: 'info', message: 'Generating complete disk layout', context: { jobId: 'job-strings-legacy' } },
        { level: 'info', message: "Configuring OS disk group: ['sda']", context: { jobId: 'job-strings-legacy' } },
        { level: 'debug', message: 'Configuring Legacy BIOS boot layout', context: { jobId: 'job-strings-legacy' } },
        {
          level: 'info',
          message: 'Complete disk layout generated successfully',
          context: { jobId: 'job-strings-legacy' },
        },
        {
          level: 'info',
          message: 'Storage layout configuration built successfully',
          context: { jobId: 'job-strings-legacy' },
        },
        {
          level: 'debug',
          message: `Curtin storage config:\n${LEGACY_STRING_SIZE_YAML}`,
          context: { jobId: 'job-strings-legacy' },
        },
      ],
    });
  });

  it('skips md and vg names already in use', async () => {
    expect(await scenarios.collisions()).toStrictEqual({
      storageConfig: [
        { grub_device: true, id: 'disk-sda', path: '/dev/sda', preserve: false, type: 'disk', ptable: 'gpt' },
        {
          device: 'disk-sda',
          id: 'partition-0',
          number: 1,
          offset: 1048576,
          size: 1048576,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
          flag: 'bios_grub',
        },
        {
          device: 'disk-sda',
          id: 'partition-1',
          number: 2,
          offset: 2097152,
          size: 2147483648,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
        },
        {
          device: 'disk-sda',
          id: 'partition-2',
          number: 3,
          offset: 2149580800,
          size: 477949140991,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
        },
        { grub_device: true, id: 'disk-sdb', path: '/dev/sdb', preserve: false, type: 'disk', ptable: 'gpt' },
        {
          device: 'disk-sdb',
          id: 'partition-3',
          number: 1,
          offset: 1048576,
          size: 1048576,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
          flag: 'bios_grub',
        },
        {
          device: 'disk-sdb',
          id: 'partition-4',
          number: 2,
          offset: 2097152,
          size: 2147483648,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
        },
        {
          device: 'disk-sdb',
          id: 'partition-5',
          number: 3,
          offset: 2149580800,
          size: 477949140991,
          type: 'partition',
          preserve: false,
          wipe: 'superblock',
        },
        {
          devices: ['partition-1', 'partition-4'],
          id: 'raid-2',
          name: 'md2',
          raidlevel: 'raid1',
          type: 'raid',
          preserve: false,
          wipe: 'superblock',
        },
        {
          fstype: 'ext4',
          id: 'format-0',
          preserve: false,
          type: 'format',
          volume: 'raid-2',
          extra_options: ['-E', 'nodiscard'],
        },
        {
          devices: ['partition-2', 'partition-5'],
          id: 'raid-4',
          name: 'md4',
          raidlevel: 'raid1',
          type: 'raid',
          preserve: false,
          wipe: 'superblock',
        },
        {
          fstype: 'ext4',
          id: 'format-1',
          preserve: false,
          type: 'format',
          volume: 'raid-4',
          extra_options: ['-E', 'nodiscard'],
        },
        { device: 'format-1', id: 'mount-1', path: '/', type: 'mount' },
        { grub_device: false, id: 'disk-sdc', path: '/dev/sdc', preserve: false, type: 'disk', ptable: 'gpt' },
        { grub_device: false, id: 'disk-sdd', path: '/dev/sdd', preserve: false, type: 'disk', ptable: 'gpt' },
        {
          devices: ['disk-sdc', 'disk-sdd'],
          id: 'lvm_volgroup-2',
          name: 'vg2',
          type: 'lvm_volgroup',
          preserve: false,
          wipe: 'superblock',
        },
        {
          id: 'lvm_partition-0',
          name: 'lv-0',
          type: 'lvm_partition',
          volgroup: 'lvm_volgroup-2',
          preserve: false,
          wipe: 'superblock',
        },
        {
          fstype: 'ext4',
          id: 'format-2',
          preserve: false,
          type: 'format',
          volume: 'lvm_partition-0',
          extra_options: ['-E', 'nodiscard'],
        },
        { device: 'format-2', id: 'mount-2', path: '/data', type: 'mount', options: 'nofail,defaults' },
        { grub_device: false, id: 'disk-sde', path: '/dev/sde', preserve: false, type: 'disk', ptable: 'gpt' },
        { grub_device: false, id: 'disk-sdf', path: '/dev/sdf', preserve: false, type: 'disk', ptable: 'gpt' },
        { grub_device: false, id: 'disk-sdg', path: '/dev/sdg', preserve: false, type: 'disk', ptable: 'gpt' },
        { grub_device: false, id: 'disk-sdh', path: '/dev/sdh', preserve: false, type: 'disk', ptable: 'gpt' },
        { grub_device: false, id: 'disk-sdi', path: '/dev/sdi', preserve: false, type: 'disk', ptable: 'gpt' },
        { grub_device: false, id: 'disk-sdj', path: '/dev/sdj', preserve: false, type: 'disk', ptable: 'gpt' },
        {
          devices: ['disk-sde', 'disk-sdf', 'disk-sdg'],
          id: 'raid-5',
          name: 'md5',
          raidlevel: 'raid5',
          type: 'raid',
          preserve: false,
          wipe: 'superblock',
        },
        {
          devices: ['disk-sdh', 'disk-sdi', 'disk-sdj'],
          id: 'raid-6',
          name: 'md6',
          raidlevel: 'raid5',
          type: 'raid',
          preserve: false,
          wipe: 'superblock',
        },
        {
          devices: ['raid-5', 'raid-6'],
          id: 'raid-7',
          name: 'md7',
          raidlevel: 'raid0',
          type: 'raid',
          preserve: false,
          wipe: 'superblock',
        },
        {
          fstype: 'ext4',
          id: 'format-3',
          preserve: false,
          type: 'format',
          volume: 'raid-7',
          extra_options: ['-E', 'nodiscard'],
        },
        { device: 'format-3', id: 'mount-3', path: '/bulk', type: 'mount', options: 'nofail,defaults' },
        { device: 'format-0', id: 'mount-0', path: '/boot', type: 'mount' },
      ],
      yamlContent: COLLISIONS_YAML,
      bootMounts: [{ device: 'format-0', id: 'mount-0', path: '/boot', type: 'mount' }],
      efiDisks: [],
      grubDisks: ['/dev/sda', '/dev/sdb'],
      encryptedVolumes: [],
      counters: { partition: 6, format: 4, mount: 4, raid: 8, lvm: 3, lvmPartition: 1, dmCrypt: 0 },
      groups: [
        { wipe: true, encrypt: false },
        { wipe: true, encrypt: false },
        { wipe: true, encrypt: false },
      ],
      keyCalls: 0,
      logs: [
        { level: 'info', message: 'Building storage layout configuration', context: { jobId: 'job-collide' } },
        { level: 'info', message: 'Generating complete disk layout', context: { jobId: 'job-collide' } },
        { level: 'info', message: "Configuring OS disk group: ['sda', 'sdb']", context: { jobId: 'job-collide' } },
        { level: 'debug', message: 'Configuring Legacy BIOS boot layout', context: { jobId: 'job-collide' } },
        {
          level: 'info',
          message: "Configuring data disk group: ['sdc', 'sdd'] -> /data",
          context: { jobId: 'job-collide' },
        },
        {
          level: 'info',
          message: "Configuring data disk group: ['sde', 'sdf', 'sdg', 'sdh', 'sdi', 'sdj'] -> /bulk",
          context: { jobId: 'job-collide' },
        },
        { level: 'info', message: 'Complete disk layout generated successfully', context: { jobId: 'job-collide' } },
        {
          level: 'info',
          message: 'Storage layout configuration built successfully',
          context: { jobId: 'job-collide' },
        },
        { level: 'debug', message: `Curtin storage config:\n${COLLISIONS_YAML}`, context: { jobId: 'job-collide' } },
      ],
    });
  });
});

async function caught(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (e) {
    return e;
  }
  throw new Error('expected a rejection');
}

function errorShape(e: unknown) {
  if (!(e instanceof Error)) return { thrown: e };
  return {
    ctor: e.constructor.name,
    name: e.name,
    message: e.message,
    curtin: e instanceof CurtinServiceError,
    config: e instanceof StorageConfigError,
    layout: e instanceof StorageLayoutError,
  };
}

const configError = (message: string) => ({
  ctor: 'StorageConfigError',
  name: 'StorageConfigError',
  message,
  curtin: true,
  config: true,
  layout: false,
});

const layoutError = (message: string) => ({
  ctor: 'StorageLayoutError',
  name: 'StorageLayoutError',
  message,
  curtin: true,
  config: false,
  layout: true,
});

const typeError = (message: string) => ({
  ctor: 'TypeError',
  name: 'TypeError',
  message,
  curtin: false,
  config: false,
  layout: false,
});

const UEFI_PRELUDE = (jobId: string): LogLine[] => [
  { level: 'info', message: 'Building storage layout configuration', context: { jobId } },
  { level: 'info', message: 'Generating complete disk layout', context: { jobId } },
  { level: 'info', message: "Configuring OS disk group: ['sda']", context: { jobId } },
  { level: 'debug', message: 'Configuring UEFI boot layout', context: { jobId } },
];

describe('partition geometry', () => {
  it('computes UEFI geometry for number and bigint sizes', () => {
    expect(Object.entries(computeUefiPartitionGeometry(DISK))).toStrictEqual([
      ['efi_offset', 1048576],
      ['efi_size', 1127219200],
      ['root_offset', 1128267776],
      ['root_size', 478970454015],
    ]);
    expect(Object.entries(computeUefiPartitionGeometry(36_028_797_018_963_968_123n))).toStrictEqual([
      ['efi_offset', 1048576n],
      ['efi_size', 1127219200n],
      ['root_offset', 1128267776n],
      ['root_size', 36028797017830441082n],
    ]);
  });

  it('computes legacy geometry for number and bigint sizes', () => {
    expect(Object.entries(computeLegacyPartitionGeometry(DISK))).toStrictEqual([
      ['bios_offset', 1048576],
      ['bios_size', 1048576],
      ['boot_offset', 2097152],
      ['boot_size', 2147483648],
      ['root_offset', 2149580800],
      ['root_size', 477949140991],
    ]);
    expect(Object.entries(computeLegacyPartitionGeometry(36_028_797_018_963_968_123n))).toStrictEqual([
      ['bios_offset', 1048576n],
      ['bios_size', 1048576n],
      ['boot_offset', 2097152n],
      ['boot_size', 2147483648n],
      ['root_offset', 2149580800n],
      ['root_size', 36028797016809128058n],
    ]);
  });
});

describe('exported helpers', () => {
  it('normalizes md names', () => {
    const inputs: unknown[] = [
      'md0',
      '/dev/md127',
      ' md5 ',
      'foo/md3',
      'md',
      'mdx',
      'xmd3',
      'md5p1',
      'nvme0n1',
      7,
      null,
    ];
    expect(inputs.map(normalizeMdName)).toStrictEqual([
      'md0',
      'md127',
      'md5',
      'md3',
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
  });

  it('splits partitions into two inner groups', () => {
    expect(splitIntoInnerGroups(['a', 'b', 'c', 'd', 'e'])).toStrictEqual([
      ['a', 'b', 'c'],
      ['d', 'e'],
    ]);
    expect(splitIntoInnerGroups(['a', 'b', 'c', 'd'])).toStrictEqual([
      ['a', 'b'],
      ['c', 'd'],
    ]);
    expect(splitIntoInnerGroups([])).toStrictEqual([[], []]);
  });

  it('decomposes RAID60 into two RAID6 arrays under a RAID0', async () => {
    const disks = ['sdb', 'sdc', 'sdd', 'sde', 'sdf', 'sdg', 'sdh', 'sdi'];
    const curtin = await createCurtinService('/target', [root(), data(disks, 'raid60', '/bulk')], { uefi: true });
    await curtin.buildLayout();
    const raids = curtin.storageConfig.filter((e) => e.type === 'raid');
    expect(raids).toStrictEqual([
      {
        devices: ['disk-sdb', 'disk-sdc', 'disk-sdd', 'disk-sde'],
        id: 'raid-0',
        name: 'md0',
        raidlevel: 'raid6',
        type: 'raid',
        preserve: false,
        wipe: 'superblock',
      },
      {
        devices: ['disk-sdf', 'disk-sdg', 'disk-sdh', 'disk-sdi'],
        id: 'raid-1',
        name: 'md1',
        raidlevel: 'raid6',
        type: 'raid',
        preserve: false,
        wipe: 'superblock',
      },
      {
        devices: ['raid-0', 'raid-1'],
        id: 'raid-2',
        name: 'md2',
        raidlevel: 'raid0',
        type: 'raid',
        preserve: false,
        wipe: 'superblock',
      },
    ]);
  });
});

describe('getLayoutInfo', () => {
  it('reports the config before a build', async () => {
    const curtin = await createCurtinService('/target', [root()], { uefi: true });
    expect(curtin.getLayoutInfo()).toStrictEqual({
      config: { target_dir: '/target', uefi: true, disk_groups: 1 },
      generated: {
        storage_objects: 0,
        efi_disks: [],
        grub_disks: [],
        boot_mounts: 0,
        storage_config: [],
        yaml_content: '',
      },
      counters: { partitions: 0, formats: 0, mounts: 0, raids: 0, lvm_groups: 0, lvm_partitions: 0, dm_crypt: 0 },
    });
  });

  it('reports the generated layout and counters after a build', async () => {
    const curtin = await createCurtinService('/target', [root(), data(['sdb', 'sdc'], 'lvm', '/data')], {
      jobId: 'job-info',
    });
    await curtin.buildLayout();
    const info = curtin.getLayoutInfo();
    expect(info).toStrictEqual({
      config: { target_dir: '/target', uefi: false, disk_groups: 2 },
      generated: {
        storage_objects: 14,
        efi_disks: [],
        grub_disks: ['/dev/sda'],
        boot_mounts: 1,
        storage_config: curtin.storageConfig,
        yaml_content: curtin.yamlContent,
      },
      counters: { partitions: 3, formats: 3, mounts: 3, raids: 0, lvm_groups: 1, lvm_partitions: 1, dm_crypt: 0 },
    });
    expect(info['generated']).toHaveProperty('storage_config', curtin.storageConfig);
  });
});

describe('LUKS keys', () => {
  it('draws a distinct UUID per dm_crypt volume by default and never logs it', async () => {
    const curtin = directService(
      [
        { disks: ['sda'], config: 'direct', format: 'ext4', mountpoint: '/', diskSize: DISK },
        { disks: ['sdb'], config: 'direct', format: 'ext4', mountpoint: '/data', diskSize: DISK, encrypt: true },
        { disks: ['sdc'], config: 'lvm', format: 'xfs', mountpoint: '/srv', diskSize: DISK, encrypt: true },
      ],
      true,
    );
    await curtin.buildLayout();
    const keys = curtin.storageConfig.flatMap((e: CurtinStorageEntry) => ('key' in e ? [e.key] : []));
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(2);
    for (const key of keys) {
      expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(curtin.yamlContent).toContain(`key: ${key}\n`);
      expect(logs.filter((l) => l.message.includes(key))).toStrictEqual([]);
    }
    expect(logs.filter((l) => l.message.includes('key: <redacted>'))).toHaveLength(1);
  });

  it('calls an injected factory once per volume on every build', async () => {
    const keys = countingKeys();
    const curtin = directService(
      [
        { disks: ['sda'], config: 'direct', format: 'ext4', mountpoint: '/', diskSize: DISK },
        { disks: ['sdb'], config: 'direct', format: 'ext4', mountpoint: '/data', diskSize: DISK, encrypt: true },
      ],
      false,
      keys.factory,
    );
    await curtin.buildLayout();
    const first = curtin.yamlContent;
    await curtin.buildLayout();
    expect(keys.calls).toBe(2);
    expect(first).toContain('key: luks-key-1\n');
    expect(curtin.yamlContent).toBe(first.replace('key: luks-key-1\n', 'key: luks-key-2\n'));
    expect(curtin.counters.dmCrypt).toBe(1);
  });
});

describe('errors', () => {
  it('reports the first missing key of a disk group', async () => {
    const e = await caught(() => createCurtinService('/target', [{ config: 'direct', mountpoint: '/' }]));
    expect(errorShape(e)).toStrictEqual(configError("'disks'"));
    const f = await caught(() =>
      createCurtinService('/target', [{ disks: ['sda'], config: 'direct', mountpoint: '/' }]),
    );
    expect(errorShape(f)).toStrictEqual(configError("'format'"));
    expect(logs).toStrictEqual([]);
  });

  it('rejects an invalid disk size during the build', async () => {
    const sizes: [unknown, string][] = [
      ['abc', "invalid integer: 'abc'"],
      ['1_000_', "invalid integer: '1_000_'"],
      ['  ', "invalid integer: '  '"],
      [null, 'expected a string or number for disk size, got null'],
    ];
    for (const [diskSize, message] of sizes) {
      logs.length = 0;
      const curtin = await createCurtinService('/target', [root({ disk_size: diskSize })], {
        uefi: true,
        jobId: 'job-bad',
      });
      const e = await caught(() => curtin.buildLayout());
      expect(errorShape(e)).toStrictEqual(layoutError(`Failed to build storage layout: ${message}`));
      expect(logs).toStrictEqual([
        ...UEFI_PRELUDE('job-bad'),
        { level: 'error', message: `Failed to build storage layout: ${message}`, context: { jobId: 'job-bad' } },
      ]);
    }
  });

  it('rejects a RAID with too few members without an error log', async () => {
    const curtin = await createCurtinService('/target', [root({ disks: ['sda', 'sdb'], config: 'raid5' })], {
      uefi: true,
      jobId: 'job-few',
    });
    const e = await caught(() => curtin.buildLayout());
    expect(errorShape(e)).toStrictEqual(
      layoutError('Failed to build storage layout: RAID level "raid5" requires at least 3 members; got 2'),
    );
    expect(logs.map((l) => l.level)).toStrictEqual(['info', 'info', 'info', 'debug']);
  });

  it('rejects a nested RAID50 whose inner arrays are too small', async () => {
    const curtin = await createCurtinService('/target', [
      root(),
      data(['sdb', 'sdc', 'sdd', 'sde'], 'raid50', '/bulk'),
    ]);
    const e = await caught(() => curtin.buildLayout());
    expect(errorShape(e)).toStrictEqual(
      layoutError('Failed to build storage layout: RAID level "raid5" requires at least 3 members; got 2'),
    );
    expect(curtin.storageConfig.map((c) => c.id)).toStrictEqual([
      'disk-sda',
      'partition-0',
      'partition-1',
      'partition-2',
      'format-0',
      'format-1',
      'mount-1',
      'disk-sdb',
      'disk-sdc',
      'disk-sdd',
      'disk-sde',
    ]);
  });

  it('drops encryption on a restricted mountpoint with a warning', async () => {
    const result = await viaFactory([root(), data(['sdb'], 'direct', '/tmp', { encrypt: true })], { jobId: 'job-tmp' });
    expect(result.storageConfig.filter((e) => e.type === 'dm_crypt')).toStrictEqual([]);
    expect(result.encryptedVolumes).toStrictEqual([]);
    expect(result.groups).toStrictEqual([
      { wipe: true, encrypt: false },
      { wipe: true, encrypt: false },
    ]);
    expect(result.logs.filter((l) => l.level === 'warning')).toStrictEqual([
      {
        level: 'warning',
        message:
          'Ignoring encrypt=True on /tmp — encryption requires manual unlock via SSH, which is not possible for this mountpoint',
        context: { jobId: 'job-tmp' },
      },
    ]);
  });

  it('rejects a requested size beyond the root or disk capacity', async () => {
    const tooBigRoot = await createCurtinService('/target', [root({ size: DISK })], { uefi: true });
    expect(errorShape(await caught(() => tooBigRoot.buildLayout()))).toStrictEqual(
      configError('Requested size exceeds the available root capacity on /'),
    );
    const tooBigData = await createCurtinService('/target', [root(), data(['sdb'], 'direct', '/data', { size: DISK })]);
    expect(errorShape(await caught(() => tooBigData.buildLayout()))).toStrictEqual(
      configError('Requested size exceeds the disk capacity for /data'),
    );
    expect(logs.filter((l) => l.level === 'error')).toStrictEqual([]);
  });

  it('rejects a non-integer requested size before building', async () => {
    expect(errorShape(await caught(() => createCurtinService('/target', [root({ size: 1.5 })])))).toStrictEqual(
      typeError('expected an integer number of bytes for size, got 1.5'),
    );
    expect(errorShape(await caught(() => createCurtinService('/target', [root({ size: '10' })])))).toStrictEqual(
      typeError('expected an integer number of bytes for size, got string'),
    );
  });

  it('validates disk groups and the storage config', async () => {
    const cases: [Record<string, unknown>[], string][] = [
      [[root({ disks: [] })], 'Disk group must have at least one disk'],
      [[root({ config: '' })], 'Disk group must have a configuration type'],
      [[root({ format: '' })], 'Disk group must have a filesystem format'],
      [[root({ mountpoint: '' })], 'Disk group must have a mountpoint'],
      [[root({ wipe: false, encrypt: true })], 'Cannot encrypt a preserved disk group — encryption requires wipe=True'],
      [[root({ size: 0 })], 'Disk group size must be a positive integer number of bytes'],
      [[root({ size: 10, encrypt: true })], 'Cannot set a size on an encrypted disk group'],
      [[root({ size: 10, wipe: false })], 'Cannot set a size on a preserved disk group'],
      [[], 'At least one disk group is required'],
      [
        [data(['sdb'], 'direct', '/data')],
        "Exactly one disk group must have mountpoint '/' (got 0). Without an OS disk, curtin builds only data volumes — no EFI/root partition is created and grub-install will fail.",
      ],
      [
        [root(), root({ disks: ['sdb'] })],
        "Exactly one disk group must have mountpoint '/' (got 2). Without an OS disk, curtin builds only data volumes — no EFI/root partition is created and grub-install will fail.",
      ],
    ];
    for (const [groups, message] of cases) {
      expect(errorShape(await caught(() => createCurtinService('/target', groups)))).toStrictEqual(
        configError(message),
      );
    }
    expect(errorShape(await caught(() => createCurtinService('', [root()])))).toStrictEqual(
      configError('target_dir is required'),
    );
  });

  it('rejects a build with no disk groups and logs it', async () => {
    const curtin = await createCurtinService('/target', [root()], { jobId: 'job-empty' });
    curtin.config.diskGroups = [];
    expect(errorShape(await caught(() => curtin.buildLayout()))).toStrictEqual(
      layoutError('Failed to build storage layout: No disk groups configured'),
    );
    expect(logs).toStrictEqual([
      { level: 'info', message: 'Building storage layout configuration', context: { jobId: 'job-empty' } },
      {
        level: 'error',
        message: 'Failed to build storage layout: No disk groups configured',
        context: { jobId: 'job-empty' },
      },
    ]);
  });
});
