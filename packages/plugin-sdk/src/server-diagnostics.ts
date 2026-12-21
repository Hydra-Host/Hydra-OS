/** Host token for the zone Redis reads behind a server's diagnostics. The plugin must gate callers itself. @experimental */
export const PLUGIN_SERVER_DIAGNOSTICS = Symbol.for('@hydrahost/plugin-sdk/PLUGIN_SERVER_DIAGNOSTICS');

/** @experimental */
export interface PluginReadBootTrailRequest {
  deviceId: string;
  /** Null for a device with no zone, which has no zone controller markers. */
  zoneId: string | null;
  /** The `ServerLifecycleStatus` of the server row, or null when the device has none. */
  lifecycleStatus: string | null;
  /** When the lifecycle status last changed, to age out the markers of an earlier boot. */
  statusChangedAt: Date | null;
}

/** @experimental */
export interface PluginReadHealthSnapshotRequest {
  zoneId: string;
  deviceId: string;
}

/** @experimental */
export interface PluginReadJobLogsRequest {
  zoneId: string;
  jobId: string;
  /** Stream ID of the last entry of the previous page. */
  cursor?: string;
  limit: number;
}

/** @experimental */
export interface PluginReadJobSolLogsRequest {
  zoneId: string;
  jobId: string;
  /** List offset to start from. */
  cursor: number;
  limit: number;
}

/** What the zone controller recorded after the iPXE chain fetch; every field is null when nothing was recorded. @experimental */
export interface PluginBootHandoff {
  /** Discovery image flavor the chain booted (`light` or `full`). */
  flavor: string | null;
  /** Why that flavor was chosen. */
  flavorReason: string | null;
  /** `static`, `dhcp-fallback` or `dhcp`. */
  kernelNetwork: string | null;
  kernelIp: string | null;
  /** Epoch milliseconds. */
  imagesFetchedAt: number | null;
  /** Epoch milliseconds. */
  isoFetchedAt: number | null;
  /** Epoch milliseconds. */
  liveContactAt: number | null;
  /** Epoch milliseconds. */
  chainGaveUpAt: number | null;
}

/** The markers of one PXE MAC. `chainReached` and `pxe` are unknown, not false, when `readError` is set. @experimental */
export interface PluginBootTrail {
  /** Last DHCP decision; the outcome is `unrecognized` when the hub does not know the value. Null when none was recorded. */
  pxe: { outcome: string; atMs: number } | null;
  chainReached: boolean | null;
  chainAtMs: number | null;
  chainDeviceMismatch: boolean;
  readError: string | null;
  handoff: PluginBootHandoff;
}

/** Whether the hub expects the machine to network-boot. @experimental */
export interface PluginBootExpected {
  expected: boolean;
  /** ISO 8601; null when not expected. */
  since: string | null;
  reason: 'provisioning-status' | 'active-job' | 'none';
}

/** The boot trail of a device and the interface it was read for. @experimental */
export interface PluginDeviceBootTrail {
  deviceId: string;
  pxeMac: string | null;
  pxeInterface: string | null;
  pxeMacSource: 'marker' | 'address' | 'name-order' | null;
  candidateMacs: string[];
  zoneId: string | null;
  trail: PluginBootTrail;
  bootExpected: PluginBootExpected;
  /** ISO 8601, hub clock. */
  readAt: string;
}

/** The live probe snapshot the zone controller writes. Each probe is null when skipped or unknown. @experimental */
export interface PluginDeviceHealthSnapshot {
  device_id: string;
  primary_reachable: boolean | null;
  bmc_icmp_reachable: boolean | null;
  bmc_ipmi_reachable: boolean | null;
  bmc_redfish_reachable: boolean | null;
  bmc_creds_valid: boolean | null;
  powered_on: boolean | null;
  brokkr_live_running: boolean | null;
  pxe_link_clean: boolean | null;
  /** Zone controller clock, Unix epoch seconds with a fractional part. */
  checked_at: number;
}

/** @experimental */
export interface PluginJobLogEntry {
  /** Redis stream entry ID, usable as the next `cursor`. */
  id: string;
  /** ISO 8601. */
  timestamp: string;
  logLevel: string;
  message: string;
  appName: string;
  appClassName: string;
}

/** @experimental */
export interface PluginJobLogsPage {
  /** Oldest first. */
  entries: PluginJobLogEntry[];
  /** Null when the page was not full. */
  nextCursor: string | null;
}

/** @experimental */
export interface PluginJobSolLogEntry {
  /** Absolute list offset, usable as the next `cursor`. */
  index: number;
  /** ISO 8601. */
  timestamp: string;
  message: string;
}

/** @experimental */
export interface PluginJobSolLogsPage {
  /** Oldest first. */
  entries: PluginJobSolLogEntry[];
  /** Null when the page was not full. */
  nextCursor: number | null;
  /** True once the zone controller has finished capturing the serial console. */
  complete: boolean;
}

/** The shapes are the hub's own, and the plugin still validates each answer at its boundary. @experimental */
export interface PluginServerDiagnostics {
  /** The PXE and iPXE boot trail of the device. */
  readBootTrail(input: PluginReadBootTrailRequest): Promise<PluginDeviceBootTrail>;

  /** The live snapshot, or null when none is readable. */
  readHealthSnapshot(input: PluginReadHealthSnapshotRequest): Promise<PluginDeviceHealthSnapshot | null>;

  /** One page of the job log stream. */
  readJobLogs(input: PluginReadJobLogsRequest): Promise<PluginJobLogsPage>;

  /** One page of the serial console capture of a job. */
  readJobSolLogs(input: PluginReadJobSolLogsRequest): Promise<PluginJobSolLogsPage>;
}
