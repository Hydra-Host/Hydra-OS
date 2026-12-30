import { getErrorMessage } from '../../common/error-utils';
import { logWarning } from '../../logger/logger.service';
import { collectZoneDeviceAddresses, type ActiveDevicesCache } from '../common/active-devices.service';

export const PROMETHEUS_TARGET_POLICY = Symbol('PROMETHEUS_TARGET_POLICY');

export interface PrometheusTargetPolicy {
  // throws PrometheusTargetsUnavailableError while no address list could be read
  isAllowed(targetIp: string, jobId: string): Promise<boolean>;
}

// the scan walks the shared keyspace, so a caller can never make it run more than once per miss interval
const REFRESH_INTERVAL_MS = 300_000;
const MISS_RESCAN_INTERVAL_MS = 60_000;

export class PrometheusTargetsUnavailableError extends Error {
  constructor() {
    super('device address list unavailable');
    this.name = 'PrometheusTargetsUnavailableError';
  }
}

// Allows only addresses that the hub published for a device of this zone. The raw string is compared,
// so a non-canonical form (leading zeros) never matches the canonical address of an atom.
export class ZoneDeviceTargetPolicy implements PrometheusTargetPolicy {
  private addresses: ReadonlySet<string> | null = null;
  private lastAttemptAt = 0;
  private inflight: Promise<void> | null = null;

  constructor(
    private readonly cacheGetter: () => ActiveDevicesCache,
    private readonly now: () => number = Date.now,
  ) {}

  async isAllowed(targetIp: string, jobId: string): Promise<boolean> {
    const age = this.now() - this.lastAttemptAt;
    const known = this.addresses;
    if (known === null) {
      if (this.inflight !== null || age >= MISS_RESCAN_INTERVAL_MS) await this.refresh(jobId);
      if (this.addresses === null) throw new PrometheusTargetsUnavailableError();
      return this.addresses.has(targetIp);
    }
    if (known.has(targetIp)) {
      if (age >= REFRESH_INTERVAL_MS) void this.refresh(jobId).catch(() => undefined);
      return true;
    }
    if (this.inflight !== null || age >= MISS_RESCAN_INTERVAL_MS) await this.refresh(jobId);
    return this.addresses?.has(targetIp) ?? false;
  }

  private refresh(jobId: string): Promise<void> {
    this.inflight ??= this.scan(jobId).finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async scan(jobId: string): Promise<void> {
    this.lastAttemptAt = this.now();
    try {
      this.addresses = await collectZoneDeviceAddresses(this.cacheGetter(), jobId);
    } catch (error) {
      await logWarning(`prometheus target policy: device address scan failed: ${getErrorMessage(error)}`, { jobId });
    }
  }
}
