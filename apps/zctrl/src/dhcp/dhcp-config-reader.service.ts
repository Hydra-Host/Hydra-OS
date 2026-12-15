import { getErrorMessage } from '../common/error-utils';
import { GatedScan, type ConfigScanGate } from '../common/redis/config-generation-gate';
import { dhcpConfigScanPattern, dhcpZoneConfigKey } from '../common/redis/redis-keys';
import { readAtom, type AtomCache } from '../device-record/atom/atom-fetcher';
import { ContextLogger } from '../logger/logger.service';

import {
  DhcpAtomValueSchema,
  DhcpZoneOpsAtomValueSchema,
  type DhcpAtomValue,
  type DhcpZoneOpsAtomValue,
} from './dhcp-atom-value.schema';

// Regex to extract prefixId from atom keys of the form "prefix:<uuid>:config:dhcp".
const PREFIX_ID_PATTERN = /^prefix:([^:]+):config:dhcp$/;

/** Fail-closed: a Redis error must yield { ok: false } (callers preserve current state), never
 *  an empty map — an empty map tells the engine "no DHCP anywhere" — and must not throw. */
export type DhcpConfigReadResult = { ok: true; configs: Map<string, DhcpAtomValue> } | { ok: false };

export type AtomReaderRedis = AtomCache & {
  scan(pattern: string, jobId?: string): Promise<string[]>;
};

export class DhcpConfigReaderService {
  private readonly prefixConfigs: GatedScan<Map<string, DhcpAtomValue>>;

  constructor(
    private readonly redis: AtomReaderRedis,
    private readonly logger: ContextLogger,
    gate: ConfigScanGate | null = null,
  ) {
    this.prefixConfigs = new GatedScan(gate, (configs) => new Map(configs));
  }

  async readAll(jobId: string = ''): Promise<DhcpConfigReadResult> {
    const configs = await this.prefixConfigs.read(jobId, () => this.scanAll(jobId));
    return configs === null ? { ok: false } : { ok: true, configs };
  }

  private async scanAll(jobId: string): Promise<Map<string, DhcpAtomValue> | null> {
    let keys: string[];
    try {
      keys = await this.redis.scan(dhcpConfigScanPattern(), jobId);
    } catch (error) {
      void this.logger.warning(`Failed to SCAN DHCP config atoms — returning unavailable: ${getErrorMessage(error)}`, {
        jobId,
      });
      return null;
    }

    const configs = new Map<string, DhcpAtomValue>();

    let entries: Array<{ key: string; value: DhcpAtomValue | null }>;
    try {
      entries = await Promise.all(
        keys.map(async (key) => ({ key, value: await readAtom(this.redis, key, DhcpAtomValueSchema, { jobId }) })),
      );
    } catch (error) {
      void this.logger.warning(`Failed to read DHCP config atoms — returning unavailable: ${getErrorMessage(error)}`, {
        jobId,
      });
      return null;
    }

    for (const { key, value } of entries) {
      if (value === null) continue;

      const prefixId = PREFIX_ID_PATTERN.exec(key)?.[1];
      if (prefixId === undefined) {
        void this.logger.warning(`DHCP config atom key does not match expected pattern: ${key}`, { jobId });
        continue;
      }
      configs.set(prefixId, value);
    }

    return configs;
  }

  /** Null on absent atom or read failure — callers keep their current runtime tuning. */
  async readZoneOps(jobId: string = ''): Promise<DhcpZoneOpsAtomValue | null> {
    try {
      return await readAtom(this.redis, dhcpZoneConfigKey(), DhcpZoneOpsAtomValueSchema, { jobId });
    } catch (error) {
      void this.logger.warning(
        `Failed to read DHCP zone ops atom — keeping current runtime tuning: ${getErrorMessage(error)}`,
        { jobId },
      );
      return null;
    }
  }
}
