// Proves the next-config read (early returns, override callback order, withdrawn-atom fallback), the config diff and cache build.
// The config source is an in-memory fake that records its call order.
import { describe, expect, it, vi } from 'vitest';

import { DnsCache } from '../cache.js';
import type { DnsConfigAtomValue, DnsPrefixOverrideAtomValue } from '../dns-atom-value.schema.js';
import { buildDnsCache, diffDnsConfig, readNextDnsConfig } from '../dns-config-refresh.js';
import type {
  DnsConfigSource,
  DnsPrefixOverrideReadResult,
  DnsZoneConfigReadResult,
} from '../dns-config-source.port.js';
import { defaultDnsConfig, type DnsConfig } from '../dns.config.js';

const BASE: DnsConfig = { ...defaultDnsConfig({ BRIDGE_HOSTNAME: 'zctrl-1' }), enabled: false };

const ATOM: DnsConfigAtomValue = {
  enabled: true,
  upstreamResolvers: ['1.1.1.1'],
  ttlSeconds: 30,
  cacheSize: 0,
  ownedDomain: 'lan',
  hostnames: [],
};

const OVERRIDE: DnsPrefixOverrideAtomValue = { serveDns: true, upstreamOverride: ['9.9.9.9'] };

function source(zone: DnsZoneConfigReadResult, prefix: DnsPrefixOverrideReadResult, calls: string[]): DnsConfigSource {
  return {
    readZoneConfig: () => {
      calls.push('zone');
      return Promise.resolve(zone);
    },
    readPrefixOverrides: () => {
      calls.push('prefix');
      return Promise.resolve(prefix);
    },
  };
}

describe('readNextDnsConfig', () => {
  it('keeps the current config on a zone read error without reading prefixes', async () => {
    const calls: string[] = [];
    const onOverrides = vi.fn();
    const reader = source({ ok: false, reason: 'error' }, { ok: true, overrides: new Map() }, calls);

    await expect(readNextDnsConfig(reader, BASE, 'job-1', onOverrides)).resolves.toBeNull();
    expect(calls).toEqual(['zone']);
    expect(onOverrides).not.toHaveBeenCalled();
  });

  it('falls back to the baseline when the zone atom is missing, ignoring prefix overrides', async () => {
    const calls: string[] = [];
    const onOverrides = vi.fn();
    const reader = source(
      { ok: false, reason: 'missing' },
      { ok: true, overrides: new Map([['p1', OVERRIDE]]) },
      calls,
    );

    await expect(readNextDnsConfig(reader, BASE, 'job-1', onOverrides)).resolves.toBe(BASE);
    expect(calls).toEqual(['zone']);
    expect(onOverrides).not.toHaveBeenCalled();
  });

  it('keeps the current config when the prefix read fails after a good zone read', async () => {
    const calls: string[] = [];
    const onOverrides = vi.fn();
    const reader = source({ ok: true, config: ATOM }, { ok: false }, calls);

    await expect(readNextDnsConfig(reader, BASE, 'job-1', onOverrides)).resolves.toBeNull();
    expect(calls).toEqual(['zone', 'prefix']);
    expect(onOverrides).not.toHaveBeenCalled();
  });

  it('reports overrides after the prefix read and merges their upstreams', async () => {
    const calls: string[] = [];
    const overrides = new Map([['p1', OVERRIDE]]);
    const reader = source({ ok: true, config: ATOM }, { ok: true, overrides }, calls);

    const next = await readNextDnsConfig(reader, BASE, 'job-1', (seen) => {
      calls.push('onOverrides');
      expect(seen).toBe(overrides);
    });

    expect(calls).toEqual(['zone', 'prefix', 'onOverrides']);
    expect(next?.enabled).toBe(true);
    expect(next?.upstreamResolvers).toEqual(['9.9.9.9']);
  });

  it('reports an empty override map and keeps the zone upstreams', async () => {
    const onOverrides = vi.fn();
    const reader = source({ ok: true, config: ATOM }, { ok: true, overrides: new Map() }, []);

    const next = await readNextDnsConfig(reader, BASE, 'job-1', onOverrides);

    expect(onOverrides).toHaveBeenCalledTimes(1);
    expect(next?.upstreamResolvers).toEqual(['1.1.1.1']);
  });
});

describe('diffDnsConfig', () => {
  it('returns null when nothing runtime-relevant changed', () => {
    expect(diffDnsConfig(BASE, { ...BASE })).toBeNull();
  });

  it('flags enabled, poll and cache parameter changes independently', () => {
    expect(diffDnsConfig(BASE, { ...BASE, enabled: true })).toEqual({
      enabledChanged: true,
      pollChanged: false,
      cacheParamsChanged: false,
    });
    expect(diffDnsConfig(BASE, { ...BASE, pollMs: BASE.pollMs + 1 })).toEqual({
      enabledChanged: false,
      pollChanged: true,
      cacheParamsChanged: false,
    });
    expect(diffDnsConfig(BASE, { ...BASE, negTtlSeconds: BASE.negTtlSeconds + 1 })).toEqual({
      enabledChanged: false,
      pollChanged: false,
      cacheParamsChanged: true,
    });
  });

  it('reports a change with no flags when only the upstreams moved', () => {
    expect(diffDnsConfig(BASE, { ...BASE, upstreamResolvers: ['8.8.8.8'] })).toEqual({
      enabledChanged: false,
      pollChanged: false,
      cacheParamsChanged: false,
    });
  });
});

describe('buildDnsCache', () => {
  it('builds no cache for a zero cache size', () => {
    expect(buildDnsCache({ ...BASE, cacheSize: 0 })).toBeUndefined();
  });

  it('builds a cache for a positive cache size', () => {
    expect(buildDnsCache({ ...BASE, cacheSize: 16 })).toBeInstanceOf(DnsCache);
  });
});
