import type { IPMIDevice, IPMIResult } from '@repo/ipmi';

export interface SolProvisioningCache {
  get(key: string, jobId?: string): Promise<string | null>;
  set(key: string, value: string, ttl?: number | null, jobId?: string): Promise<unknown>;
  delete(key: string, jobId?: string): Promise<number>;
}

export type SolProvisioningCipherFn = (device: IPMIDevice, deviceId?: string | null) => Promise<string | null>;

export type SolProvisioningTransportFn = (
  command: readonly string[],
  password: string,
  timeout: number,
  opts: { cipherUsed?: string | null; jobId?: string },
) => Promise<IPMIResult>;

export interface SolProvisioningHandlers {
  solInfo(device: IPMIDevice, channel: number, opts: { timeout?: number }): Promise<IPMIResult>;
  solSetEnabled(device: IPMIDevice, enabled: boolean, channel: number, opts: { timeout?: number }): Promise<IPMIResult>;
  solPayloadStatus(
    device: IPMIDevice,
    channel: number,
    userId: number,
    opts: { timeout?: number },
  ): Promise<IPMIResult>;
  solPayloadEnable(
    device: IPMIDevice,
    channel: number,
    userId: number,
    opts: { timeout?: number },
  ): Promise<IPMIResult>;
}

export interface SolProvisioningLogger {
  info(message: string, context?: { jobId?: string }): void | Promise<void>;
  warning(message: string, context?: { jobId?: string }): void | Promise<void>;
  debug(message: string, context?: { jobId?: string }): void | Promise<void>;
}

export interface SolProvisioningDeps {
  cache: SolProvisioningCache;
  getCipher: SolProvisioningCipherFn;
  transport: SolProvisioningTransportFn;
  handlers: SolProvisioningHandlers;
  buildBaseCommand: (device: IPMIDevice) => readonly string[];
  logger?: SolProvisioningLogger;
}

export interface EnsureSolEnabledParams {
  // Null must NOT be coerced to '' — that collapses the LAN-channel cache key across BMCs; null skips caching.
  deviceId: string | null;
  bmcIp: string;
  username: string;
  password: string;
  port?: unknown;
}

export interface EnsureSolEnabledResult {
  channel: number;
  user_id: number;
  privilege: string;
  channel_sol_was_enabled: boolean;
  user_payload_was_enabled: boolean;
  actions: string[];
}

export interface SolCommandContext {
  readonly jobId: string;
  readonly logger: SolProvisioningLogger;
  runRaw(device: IPMIDevice, extraArgv: readonly string[]): Promise<IPMIResult>;
}
