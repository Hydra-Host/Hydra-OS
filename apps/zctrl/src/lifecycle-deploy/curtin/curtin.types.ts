import type { LoggerPort } from '@repo/utils';

export interface DiskConfigEntry {
  grub_device: boolean;
  id: string;
  path: string;
  preserve: boolean;
  type: string;
  ptable?: string;
}

export interface PartitionConfigEntry {
  device: string;
  id: string;
  number: number;
  offset: number;
  size: number;
  type: string;
  preserve: boolean;
  wipe?: string;
  flag?: string;
  grub_device?: boolean;
}

export interface FormatConfigEntry {
  fstype: string;
  id: string;
  preserve: boolean;
  type: string;
  volume: string;
  extra_options?: string[];
}

export interface MountConfigEntry {
  device: string;
  id: string;
  path: string;
  type: string;
  options?: string;
}

export interface RaidConfigEntry {
  devices: string[];
  id: string;
  name: string;
  raidlevel: string;
  type: string;
  preserve: boolean;
  wipe?: string;
}

export interface LvmVolgroupEntry {
  devices: string[];
  id: string;
  name: string;
  type: string;
  preserve: boolean;
  wipe?: string;
}

export interface LvmPartitionEntry {
  id: string;
  name: string;
  type: string;
  volgroup: string;
  preserve: boolean;
  wipe?: string;
}

export interface DmCryptEntry {
  id: string;
  type: string;
  dm_name: string;
  volume: string;
  key: string;
  preserve: boolean;
}

export type CurtinStorageEntry =
  | DiskConfigEntry
  | PartitionConfigEntry
  | FormatConfigEntry
  | MountConfigEntry
  | RaidConfigEntry
  | LvmVolgroupEntry
  | LvmPartitionEntry
  | DmCryptEntry;

export interface EncryptedVolume {
  device: string;
  mapper: string;
  mountpoint: string;
  fs_type: string;
  label: string;
}

export interface CurtinServiceOptions {
  vgNames?: ReadonlySet<unknown> | null;
  mdNames?: ReadonlySet<unknown> | null;
  luksKeyFactory?: (() => string) | null;
  logger?: LoggerPort;
}
