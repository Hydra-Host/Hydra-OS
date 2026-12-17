import { DnsCache } from './cache.js';
import { atomToDnsConfig, dnsConfigChanged, mergePrefixOverrides } from './dns-atom-merger.js';
import type { DnsPrefixOverrideAtomValue } from './dns-atom-value.schema.js';
import type { DnsConfigSource } from './dns-config-source.port.js';
import type { DnsConfig } from './dns.config.js';

export interface DnsConfigChange {
  enabledChanged: boolean;
  pollChanged: boolean;
  cacheParamsChanged: boolean;
}

/** Resolves null when a read failed and the current config must stay applied. */
export async function readNextDnsConfig(
  reader: DnsConfigSource,
  baseConfig: DnsConfig,
  jobId: string,
  onPrefixOverrides: (overrides: ReadonlyMap<string, DnsPrefixOverrideAtomValue>) => void,
): Promise<DnsConfig | null> {
  const result = await reader.readZoneConfig(jobId);
  if (result.reason === 'error') return null;

  if (!result.ok) {
    // Zone atom withdrawn (e.g. zone deleted): fall back to the disabled baseline; per-prefix
    // atoms that outlive the zone atom (cleared only by the reconcile cron) must not steer it.
    return baseConfig;
  }

  const newConfig = atomToDnsConfig(result.config, baseConfig);
  // A transient read failure must not strip previously applied overrides — keep the current
  // config, like the zone-config error path above.
  const prefixResult = await reader.readPrefixOverrides(jobId);
  if (!prefixResult.ok) return null;
  onPrefixOverrides(prefixResult.overrides);
  if (prefixResult.overrides.size > 0) {
    return mergePrefixOverrides(newConfig, prefixResult.overrides);
  }
  return newConfig;
}

export function diffDnsConfig(current: DnsConfig, next: DnsConfig): DnsConfigChange | null {
  if (!dnsConfigChanged(current, next)) return null;
  return {
    enabledChanged: current.enabled !== next.enabled,
    pollChanged: current.pollMs !== next.pollMs,
    cacheParamsChanged:
      current.cacheSize !== next.cacheSize ||
      current.maxCacheTtlSeconds !== next.maxCacheTtlSeconds ||
      current.minCacheTtlSeconds !== next.minCacheTtlSeconds ||
      current.negTtlSeconds !== next.negTtlSeconds,
  };
}

export function buildDnsCache(cfg: DnsConfig): DnsCache | undefined {
  if (cfg.cacheSize <= 0) return undefined;
  return new DnsCache({
    capacity: cfg.cacheSize,
    maxCacheTtlSeconds: cfg.maxCacheTtlSeconds,
    minCacheTtlSeconds: cfg.minCacheTtlSeconds,
    negTtlSeconds: cfg.negTtlSeconds,
  });
}
