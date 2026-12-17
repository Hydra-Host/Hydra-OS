// Pins the log lines the sealed curtin compiler sends through an injected LoggerPort, imported from the core path.
// Also proves the core default logger leaves the storage layout and YAML unchanged.
import { describe, expect, it } from 'vitest';

import type { LoggerPort } from '@repo/utils';

import { buildStorageConfig, CurtinCompiler, StorageLayoutError } from '../curtin.service.js';

interface LogLine {
  level: string;
  message: string;
  fields: Record<string, unknown> | undefined;
}

const DISK = 480_103_981_056;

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

function recorder(): { lines: LogLine[]; logger: LoggerPort } {
  const lines: LogLine[] = [];
  const record =
    (level: string) =>
    (message: string, fields?: Record<string, unknown>): void => {
      lines.push({ level, message, fields });
    };
  return {
    lines,
    logger: { debug: record('debug'), info: record('info'), warn: record('warn'), error: record('error') },
  };
}

function root(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { disks: ['sda'], config: 'direct', format: 'ext4', mountpoint: '/', disk_size: DISK, ...overrides };
}

function compiler(
  groups: Record<string, unknown>[],
  options: { uefi?: boolean; jobId?: string },
  logger?: LoggerPort,
): CurtinCompiler {
  const config = buildStorageConfig('/target', groups, options);
  return new CurtinCompiler(config, { luksKeyFactory: () => 'luks-secret', logger });
}

describe('curtin compiler LoggerPort seam', () => {
  it('logs a successful UEFI build', async () => {
    const { lines, logger } = recorder();
    const curtin = compiler([root()], { uefi: true, jobId: 'job-uefi' }, logger);
    await curtin.buildLayout();
    expect(curtin.yamlContent).toBe(UEFI_SINGLE_YAML);
    expect(lines).toStrictEqual([
      { level: 'info', message: 'Building storage layout configuration', fields: { jobId: 'job-uefi' } },
      { level: 'info', message: 'Generating complete disk layout', fields: { jobId: 'job-uefi' } },
      { level: 'info', message: "Configuring OS disk group: ['sda']", fields: { jobId: 'job-uefi' } },
      { level: 'debug', message: 'Configuring UEFI boot layout', fields: { jobId: 'job-uefi' } },
      { level: 'info', message: 'Complete disk layout generated successfully', fields: { jobId: 'job-uefi' } },
      { level: 'info', message: 'Storage layout configuration built successfully', fields: { jobId: 'job-uefi' } },
      { level: 'debug', message: `Curtin storage config:\n${UEFI_SINGLE_YAML}`, fields: { jobId: 'job-uefi' } },
    ]);
  });

  it('rejects a RAID with too few members without an error line', async () => {
    const { lines, logger } = recorder();
    const curtin = compiler(
      [root({ disks: ['sda', 'sdb'], config: 'raid5' })],
      { uefi: true, jobId: 'job-few' },
      logger,
    );
    const failure = curtin.buildLayout();
    await expect(failure).rejects.toBeInstanceOf(StorageLayoutError);
    await expect(failure).rejects.toThrow(
      'Failed to build storage layout: RAID level "raid5" requires at least 3 members; got 2',
    );
    expect(lines).toStrictEqual([
      { level: 'info', message: 'Building storage layout configuration', fields: { jobId: 'job-few' } },
      { level: 'info', message: 'Generating complete disk layout', fields: { jobId: 'job-few' } },
      { level: 'info', message: "Configuring OS disk group: ['sda', 'sdb']", fields: { jobId: 'job-few' } },
      { level: 'debug', message: 'Configuring UEFI boot layout', fields: { jobId: 'job-few' } },
    ]);
  });

  it('warns through warn when encryption is dropped on a restricted mountpoint', async () => {
    const { lines, logger } = recorder();
    const curtin = compiler(
      [root(), root({ disks: ['sdb'], mountpoint: '/tmp', encrypt: true })],
      { jobId: 'job-tmp' },
      logger,
    );
    await curtin.buildLayout();
    expect(lines.filter((l) => l.level === 'warn')).toStrictEqual([
      {
        level: 'warn',
        message:
          'Ignoring encrypt=True on /tmp — encryption requires manual unlock via SSH, which is not possible for this mountpoint',
        fields: { jobId: 'job-tmp' },
      },
    ]);
  });

  it('never logs the LUKS key', async () => {
    const { lines, logger } = recorder();
    const curtin = compiler(
      [root(), root({ disks: ['sdb'], mountpoint: '/data', encrypt: true })],
      { uefi: true, jobId: 'job-luks' },
      logger,
    );
    await curtin.buildLayout();
    expect(curtin.yamlContent).toContain('key: luks-secret');
    expect(lines.filter((l) => l.message.includes('luks-secret'))).toStrictEqual([]);
  });

  it('builds the same layout with the core default logger', async () => {
    const { logger } = recorder();
    const recorded = compiler([root()], { uefi: true, jobId: 'job-uefi' }, logger);
    const silent = compiler([root()], { uefi: true, jobId: 'job-uefi' });
    await recorded.buildLayout();
    await silent.buildLayout();
    expect(silent.yamlContent).toBe(UEFI_SINGLE_YAML);
    expect(silent.storageConfig).toStrictEqual(recorded.storageConfig);
    expect(silent.storageConfig.map((e) => e.id)).toStrictEqual([
      'disk-sda',
      'partition-0',
      'format-0',
      'partition-1',
      'format-1',
      'mount-1',
      'mount-0',
    ]);
  });
});
