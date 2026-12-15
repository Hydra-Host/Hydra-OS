import type { BmcCredentials } from '../../common/bmc.types';
import type { WaitForHydraOsLiveOptions } from '../../hydraos-live/hydraos-live-readiness.service';

export interface PowerManagementServiceLike {
  validateCredentials(creds: BmcCredentials): Promise<Record<string, unknown>>;
  powerOff(creds: BmcCredentials): Promise<Record<string, unknown>>;
  verifyPowerOff(creds: BmcCredentials): Promise<Record<string, unknown>>;
  setBootDevice(
    creds: BmcCredentials,
    bootDevice?: unknown,
    opts?: { persistent?: boolean },
  ): Promise<Record<string, unknown>>;
  verifyBootDevice(creds: BmcCredentials, bootDevice?: unknown): Promise<Record<string, unknown>>;
  powerOn(creds: BmcCredentials): Promise<Record<string, unknown>>;
  powerStatus(creds: BmcCredentials): Promise<string>;
  verifyPowerOn(
    creds: BmcCredentials,
    opts?: { timeout?: number; pollInterval?: number },
  ): Promise<Record<string, unknown>>;
  verifyBmcRecovery(creds: BmcCredentials): Promise<Record<string, unknown>>;
}

export interface PowerManagementServiceFactoryLike {
  create(jobId: string): Promise<PowerManagementServiceLike>;
}

export interface HydraOsLiveReadinessServiceLike {
  waitForHydraOsLive(deviceId: string, opts?: WaitForHydraOsLiveOptions): Promise<boolean>;
}

export interface HydraOsLiveReadinessServiceFactoryLike {
  create(jobId: string): Promise<HydraOsLiveReadinessServiceLike>;
}

export interface StepLoggerLike {
  info(message: string, context?: { jobId?: string }): Promise<void>;
  warning(message: string, context?: { jobId?: string }): Promise<void>;
  error(message: string, context?: { jobId?: string }): Promise<void>;
}
