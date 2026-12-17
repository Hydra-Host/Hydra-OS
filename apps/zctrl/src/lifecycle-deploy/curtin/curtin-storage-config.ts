import { StorageConfigError } from './curtin.errors.js';

export interface DiskGroupInit {
  disks: string[];
  config: string;
  format: string;
  mountpoint: string;
  diskSize?: number | string | null;
  size?: number | null;
  wipe?: boolean | null;
  encrypt?: boolean | null;
}

export class DiskGroup {
  disks: string[];
  config: string;
  format: string;
  mountpoint: string;
  diskSize: number | string | null;
  size: number | null;
  wipe: boolean;
  encrypt: boolean;

  constructor(init: DiskGroupInit) {
    this.disks = init.disks;
    this.config = init.config;
    this.format = init.format;
    this.mountpoint = init.mountpoint;
    this.diskSize = init.diskSize ?? null;
    this.size = init.size ?? null;
    const rawWipe = init.wipe === undefined ? true : init.wipe;
    const rawEncrypt = init.encrypt === undefined ? false : init.encrypt;

    if (this.disks.length === 0) {
      throw new StorageConfigError('Disk group must have at least one disk');
    }
    if (!this.config) {
      throw new StorageConfigError('Disk group must have a configuration type');
    }
    if (!this.format) {
      throw new StorageConfigError('Disk group must have a filesystem format');
    }
    if (!this.mountpoint) {
      throw new StorageConfigError('Disk group must have a mountpoint');
    }
    if (!!rawEncrypt && !rawWipe) {
      throw new StorageConfigError('Cannot encrypt a preserved disk group — encryption requires wipe=True');
    }
    if (this.size !== null && (!Number.isInteger(this.size) || this.size <= 0)) {
      throw new StorageConfigError('Disk group size must be a positive integer number of bytes');
    }
    if (this.size !== null && !!rawEncrypt) {
      throw new StorageConfigError('Cannot set a size on an encrypted disk group');
    }
    if (this.size !== null && !rawWipe) {
      throw new StorageConfigError('Cannot set a size on a preserved disk group');
    }
    this.wipe = !!rawWipe;
    this.encrypt = !!rawEncrypt;
  }
}

export interface StorageConfigInit {
  targetDir: string;
  diskGroups: DiskGroup[];
  jobId?: string;
  uefi?: boolean;
}

export class StorageConfig {
  targetDir: string;
  diskGroups: DiskGroup[];
  jobId: string;
  uefi: boolean;

  constructor(init: StorageConfigInit) {
    this.targetDir = init.targetDir;
    this.diskGroups = init.diskGroups;
    this.jobId = init.jobId ?? '';
    this.uefi = init.uefi ?? false;

    if (!this.targetDir) {
      throw new StorageConfigError('target_dir is required');
    }
    if (this.diskGroups.length === 0) {
      throw new StorageConfigError('At least one disk group is required');
    }

    const rootGroups = this.diskGroups.filter((g) => g.mountpoint === '/');
    if (rootGroups.length !== 1) {
      throw new StorageConfigError(
        `Exactly one disk group must have mountpoint '/' (got ${rootGroups.length}). ` +
          'Without an OS disk, curtin builds only data volumes — no EFI/root partition is created and grub-install will fail.',
      );
    }
  }
}

export class StorageCounters {
  partition = 0;
  format = 0;
  mount = 0;
  raid = 0;
  lvm = 0;
  lvmPartition = 0;
  dmCrypt = 0;
}
