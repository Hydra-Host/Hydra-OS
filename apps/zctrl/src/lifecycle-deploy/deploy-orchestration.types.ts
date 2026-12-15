import type { OperationName, OperationOutput } from '@repo/zctrl-agent-protocol';

import type { OsLayer } from './image-source-builder.js';

export interface OsPayload {
  [key: string]: unknown;
  device_id: string;
  job_id: string;
  os_distro: unknown;
  os_version: unknown;
  os_codename: unknown;
  os_variant: unknown;
  disk_layouts: unknown;
  hostname: unknown;
  pubkeys: unknown;
  user_data: unknown;
  boot_device: unknown;
  os_layers: OsLayer[] | null;
  password_hash: unknown;
  server_token: unknown;
}

export interface ResolvedDeployTarget {
  [key: string]: unknown;
  os_payload: OsPayload;
  disk_layouts: unknown;
}

export interface PreparedStorage {
  [key: string]: unknown;
  arch?: string;
  uefi?: unknown;
  efi_disks?: string[];
  grub_disks?: string[] | null;
  fstab?: unknown;
  crypttab?: unknown;
  disk_layouts?: unknown;
  encrypted_volumes?: unknown[] | null;
  preserved_encrypted_volumes?: unknown;
  target_path?: string;
}

export type DeployDispatchFn = <N extends OperationName>(
  deviceId: string,
  operation: N,
  input: unknown,
  options?: { jobId?: string; timeoutS?: number },
) => Promise<OperationOutput<N>>;

export type NetplanNormalizer = (netplanYaml: string) => string | null;

export interface DeployOrchestrationDeps {
  normalizeNetplanYaml: NetplanNormalizer;
  dispatch?: DeployDispatchFn;
}
