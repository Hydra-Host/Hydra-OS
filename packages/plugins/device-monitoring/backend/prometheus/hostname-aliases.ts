import { isRecord } from '@repo/utils';

import type { PrometheusResponse } from '../../schemas';
import { type ActiveDeploymentNicknames, resolveNicknameKeys } from './device-display-names';
import {
  type ParsedMatcher,
  findHostnameMatchers,
  isPlainHostname,
  normalizeHostnameRegexAlternatives,
} from './promql-access-validator';

export interface DeviceHostnames {
  deviceId: string;
  labelValues: readonly string[];
  /** Lowercase nickname keys (see deploymentNicknameKeys): exact names outrank slugs derived from another device's name. */
  nicknames?: Readonly<ActiveDeploymentNicknames>;
  aliasSources?: ReadonlyMap<string, string>;
}

export interface ResolvedSelector {
  selector: string;
  deviceIds: Set<string>;
  aliasByDeviceId: Map<string, string>;
  providedAliases: Map<string, string>;
}

/** Every `hostname` label value a device's metrics carry or have carried: its uuid, provider aliases and internalName. */
export function deviceLabelValues(
  deviceId: string,
  internalName?: string | null,
  providedAliases: readonly string[] = [],
): string[] {
  const values = [deviceId, ...providedAliases, internalName ?? null];
  return [...new Set(values.filter((value): value is string => value !== null && isPlainHostname(value)))];
}

/** Resolves the names a caller uses for its devices to the label values Thanos holds, and back. */
export class HostnameIndex {
  private readonly deviceIdByLabelValue = new Map<string, string>();
  private readonly deviceIdByAlias = new Map<string, string>();
  private readonly deviceIdByNickname = new Map<string, string>();
  private readonly labelValuesByDeviceId = new Map<string, readonly string[]>();
  private readonly aliasSourceByValue = new Map<string, string>();

  constructor(devices: readonly DeviceHostnames[]) {
    for (const { deviceId, labelValues, aliasSources } of devices) {
      this.labelValuesByDeviceId.set(deviceId, labelValues);
      for (const value of labelValues) {
        const source = aliasSources?.get(value);
        if (source !== undefined) this.aliasSourceByValue.set(value, source);
        this.deviceIdByLabelValue.set(value, deviceId);
        this.deviceIdByAlias.set(value, deviceId);
      }
    }
    const { devicesByKey, ambiguous } = resolveNicknameKeys(
      devices.map(({ deviceId, nicknames }) => ({
        deviceId,
        exact: nicknames?.exact ?? [],
        slugs: nicknames?.slugs ?? [],
      })),
    );
    for (const [key, deviceIds] of devicesByKey) {
      if (ambiguous.has(key)) continue;
      const [deviceId] = deviceIds;
      if (deviceId !== undefined) this.deviceIdByNickname.set(key, deviceId);
    }
  }

  get labelValues(): ReadonlySet<string> {
    return new Set(this.deviceIdByLabelValue.keys());
  }

  has(deviceId: string): boolean {
    return this.labelValuesByDeviceId.has(deviceId);
  }

  labelValuesOf(deviceId: string): readonly string[] {
    return this.labelValuesByDeviceId.get(deviceId) ?? [];
  }

  /** Rewrites each hostname matcher that names a device to match every label value that device has carried. */
  resolve(selector: string): ResolvedSelector {
    const resolved: ResolvedSelector = {
      selector,
      deviceIds: new Set(),
      aliasByDeviceId: new Map(),
      providedAliases: new Map(),
    };
    const trimmed = selector.trim();
    let rewritten = trimmed;
    for (const matcher of findHostnameMatchers(trimmed).reverse()) {
      const aliases = this.aliasesIn(matcher);
      if (!aliases?.some((alias) => this.hasAlias(alias))) continue;

      const values = new Set<string>();
      for (const alias of aliases) {
        const deviceId = this.deviceIdForAlias(alias);
        if (deviceId === undefined) {
          values.add(alias);
          continue;
        }
        resolved.deviceIds.add(deviceId);
        resolved.aliasByDeviceId.set(deviceId, alias);
        const source = this.aliasSourceByValue.get(alias);
        if (source !== undefined) resolved.providedAliases.set(alias, source);
        for (const value of this.labelValuesByDeviceId.get(deviceId) ?? []) values.add(value);
      }
      if (values.size === new Set(aliases).size && aliases.every((alias) => values.has(alias))) continue;

      const pattern = [...values].join('|').replace(/[\\"]/g, '\\$&');
      rewritten = `${rewritten.slice(0, matcher.operatorFrom)}=~"${pattern}"${rewritten.slice(matcher.valueTo)}`;
      resolved.selector = rewritten;
    }
    return resolved;
  }

  /** Puts back the name the caller used for each device on the `hostname` label of every returned series. */
  relabel(response: PrometheusResponse, aliasByDeviceId: ReadonlyMap<string, string>): void {
    if (aliasByDeviceId.size === 0) return;

    const entries = Array.isArray(response.data)
      ? response.data
      : isRecord(response.data) && Array.isArray(response.data.result)
        ? response.data.result
        : [];
    for (const entry of entries) {
      if (!isRecord(entry)) continue;
      this.relabelSeries(entry, aliasByDeviceId);
      this.relabelSeries(entry.metric, aliasByDeviceId);
      this.relabelSeries(entry.seriesLabels, aliasByDeviceId);
    }
  }

  private hasAlias(alias: string): boolean {
    return this.deviceIdByAlias.has(alias) || this.deviceIdByNickname.has(alias.toLowerCase());
  }

  private deviceIdForAlias(alias: string): string | undefined {
    return this.deviceIdByLabelValue.get(alias) ?? this.deviceIdByNickname.get(alias.toLowerCase());
  }

  private aliasesIn(matcher: ParsedMatcher): string[] | null {
    if (matcher.kind === 'eq') return [matcher.value];
    if (matcher.kind !== 'eqr') return null;
    return normalizeHostnameRegexAlternatives(matcher.value);
  }

  private relabelSeries(labels: unknown, aliasByDeviceId: ReadonlyMap<string, string>): void {
    if (!isRecord(labels) || typeof labels.hostname !== 'string') return;
    const deviceId = this.deviceIdForAlias(labels.hostname);
    const alias = deviceId === undefined ? undefined : aliasByDeviceId.get(deviceId);
    if (alias !== undefined) labels.hostname = alias;
  }
}
