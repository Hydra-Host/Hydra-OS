import type { PluginLifecycleActor } from './lifecycle-requests';

/** Host-provided token for device operations outside the `LifecycleJob` request surface; the rescue-mode toggles create a `Reboot` lifecycle job.
 * Trust boundary matches `PLUGIN_LIFECYCLE_REQUESTS` — the plugin must gate callers itself. */
export const PLUGIN_DEVICE_OPS_REQUESTS = Symbol.for('@hydrahost/plugin-sdk/PLUGIN_DEVICE_OPS_REQUESTS');

export interface PluginForceDiscoveryRequest {
  /** Device to run hardware/inventory collection on. */
  deviceId: string;
}

export interface PluginForceDiscoveryResult {
  /** BullMQ job id (or the coalesce key when a duplicate collection was already queued). */
  jobId: string;
}

// Same values as the agent protocol's GPUVAL_PROFILES and GPUVAL_TIERS; the SDK carries no workspace dependencies.
export const GPU_VALIDATION_PROFILES = ['quick', 'standard', 'full'] as const;
export type GpuValidationProfile = (typeof GPU_VALIDATION_PROFILES)[number];

export const GPU_VALIDATION_TIERS = ['health', 'primitives', 'burnin', 'inference'] as const;
export type GpuValidationTier = (typeof GPU_VALIDATION_TIERS)[number];

export interface PluginRunGpuValidationRequest {
  /** Device in inventory to validate. */
  deviceId: string;
  /** gpuval profile: quick runs health and primitives, standard adds burn-in, full adds inference. */
  profile: GpuValidationProfile;
  /** Tiers to run instead of the whole profile. */
  tiers?: GpuValidationTier[];
}

export type PluginRunGpuValidationResult =
  | { enqueued: true; planId: string; testRunId: string }
  | { enqueued: false; skipped: true };

/** `deviceId` is the device whose active deployment is rebooted into the rescue OS. */
export interface PluginActivateRescueModeRequest extends PluginLifecycleActor {
  /** Rescue OS layer slug to boot; the host defaults this when omitted. */
  rescueOsSlug?: string;
}

/** `deviceId` is the device whose active deployment is rebooted back to its primary OS. */
export type PluginDeactivateRescueModeRequest = PluginLifecycleActor;

export interface PluginRequestDeviceHealthCheckRequest {
  /** Device the zone controller probes now instead of at the next scheduled check. */
  deviceId: string;
}

/** Same shape as api-client's `RequestDeviceHealthCheckResponse`; the SDK carries no api-client dependency. */
export interface PluginRequestDeviceHealthCheckResult {
  /** BullMQ job id of the enqueued `device_health_check` saga. */
  jobId: string;
}

/** Request-side device operations outside the `LifecycleJob` request surface. The rescue-mode toggles reject with 409 while another lifecycle job is in flight. */
export interface PluginDeviceOpsRequests {
  /** Manually enqueue the `inventory_collection` saga (the same saga the hourly cron runs). */
  requestForceDiscovery(input: PluginForceDiscoveryRequest): Promise<PluginForceDiscoveryResult>;

  /** Enqueue the `gpu_validation` saga, which runs gpuval on the device and stores its report. */
  requestRunGpuValidation(input: PluginRunGpuValidationRequest): Promise<PluginRunGpuValidationResult>;

  /** Boot the device's active deployment into a rescue OS through a `Reboot` lifecycle job. Requires an active, unlocked deployment. */
  requestActivateRescueMode(input: PluginActivateRescueModeRequest): Promise<void>;

  /** Clear the rescue OS and reboot the device's active deployment back to its primary OS through a `Reboot` lifecycle job. */
  requestDeactivateRescueMode(input: PluginDeactivateRescueModeRequest): Promise<void>;

  /** Enqueue one `device_health_check` saga now; the host refuses offline, non-server, zoneless, rejected-credential and recently checked devices. */
  requestDeviceHealthCheck(input: PluginRequestDeviceHealthCheckRequest): Promise<PluginRequestDeviceHealthCheckResult>;
}
