import type { DnsConfigAtomValue, DnsPrefixOverrideAtomValue } from './dns-atom-value.schema.js';

export type DnsZoneConfigReadResult =
  | { ok: true; config: DnsConfigAtomValue; reason?: undefined }
  | { ok: false; config?: undefined; reason: 'missing' | 'error' };

export type DnsPrefixOverrideReadResult =
  | { ok: true; overrides: Map<string, DnsPrefixOverrideAtomValue> }
  | { ok: false };

export interface DnsConfigSource {
  readZoneConfig(jobId?: string): Promise<DnsZoneConfigReadResult>;
  readPrefixOverrides(jobId?: string): Promise<DnsPrefixOverrideReadResult>;
}
