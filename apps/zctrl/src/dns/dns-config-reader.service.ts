import { getErrorMessage } from '../common/error-utils';
import { GatedScan, type ConfigScanGate } from '../common/redis/config-generation-gate';
import { dnsPrefixConfigScanPattern, dnsZoneConfigKey } from '../common/redis/redis-keys';
import { readAtom } from '../device-record/atom/atom-fetcher';
import type { AtomReaderRedis } from '../dhcp/dhcp-config-reader.service';
import type { ContextLogger } from '../logger/logger.service';

import {
  DnsConfigAtomValueSchema,
  DnsPrefixOverrideAtomValueSchema,
  type DnsConfigAtomValue,
  type DnsPrefixOverrideAtomValue,
} from './dns-atom-value.schema';
import type { DnsConfigSource, DnsPrefixOverrideReadResult, DnsZoneConfigReadResult } from './dns-config-source.port';

export type { DnsPrefixOverrideReadResult, DnsZoneConfigReadResult };

const PREFIX_ID_PATTERN = /^prefix:([^:]+):config:dns$/;

export class DnsConfigReaderService implements DnsConfigSource {
  private readonly prefixOverrides: GatedScan<Map<string, DnsPrefixOverrideAtomValue>>;

  constructor(
    private readonly redis: AtomReaderRedis,
    private readonly logger: ContextLogger,
    gate: ConfigScanGate | null = null,
  ) {
    this.prefixOverrides = new GatedScan(gate, (overrides) => new Map(overrides));
  }

  async readZoneConfig(jobId: string = ''): Promise<DnsZoneConfigReadResult> {
    let value: DnsConfigAtomValue | null;
    try {
      value = await readAtom(this.redis, dnsZoneConfigKey(), DnsConfigAtomValueSchema, { jobId });
    } catch (error) {
      void this.logger.warning(
        `Failed to read DNS zone config atom — returning unavailable: ${getErrorMessage(error)}`,
        { jobId },
      );
      return { ok: false, reason: 'error' };
    }

    if (value === null) {
      return { ok: false, reason: 'missing' };
    }

    return { ok: true, config: value };
  }

  async readPrefixOverrides(jobId: string = ''): Promise<DnsPrefixOverrideReadResult> {
    const overrides = await this.prefixOverrides.read(jobId, () => this.scanPrefixOverrides(jobId));
    return overrides === null ? { ok: false } : { ok: true, overrides };
  }

  private async scanPrefixOverrides(jobId: string): Promise<Map<string, DnsPrefixOverrideAtomValue> | null> {
    let keys: string[];
    try {
      keys = await this.redis.scan(dnsPrefixConfigScanPattern(), jobId);
    } catch (error) {
      void this.logger.warning(
        `Failed to SCAN DNS prefix override atoms — returning unavailable: ${getErrorMessage(error)}`,
        { jobId },
      );
      return null;
    }

    const overrides = new Map<string, DnsPrefixOverrideAtomValue>();

    let entries: Array<{ key: string; value: DnsPrefixOverrideAtomValue | null }>;
    try {
      entries = await Promise.all(
        keys.map((key) =>
          readAtom(this.redis, key, DnsPrefixOverrideAtomValueSchema, { jobId }).then((value) => ({ key, value })),
        ),
      );
    } catch (error) {
      void this.logger.warning(
        `Failed to read DNS prefix override atoms — returning unavailable: ${getErrorMessage(error)}`,
        { jobId },
      );
      return null;
    }

    for (const { key, value } of entries) {
      if (value === null) continue;

      const prefixId = PREFIX_ID_PATTERN.exec(key)?.[1];
      if (prefixId === undefined) {
        void this.logger.warning(`DNS prefix override atom key does not match expected pattern: ${key}`, { jobId });
        continue;
      }
      overrides.set(prefixId, value);
    }

    return overrides;
  }
}
