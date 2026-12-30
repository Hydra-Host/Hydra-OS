import { Injectable } from '@nestjs/common';

import { targetDeviceSchema, type MonitoringTier } from '@repo/monitoring-common';
import type { AppliedZoneConfig } from './telegraf-config';

import type { OwnedDevice } from './telegraf-config-renderer.service';

@Injectable()
export class TargetRegistry {
  private readonly devices = new Map<string, OwnedDevice>();
  private primed = false;
  private appliedZoneConfig: AppliedZoneConfig | null = null;

  // the registry feeds the renderer, so it re-checks what it is given even though the controller validates first
  upsert(device: OwnedDevice): void {
    if (targetDeviceSchema.safeParse(device).success) this.devices.set(device.device_id, device);
  }

  remove(deviceId: string): void {
    this.devices.delete(deviceId);
  }

  replaceAll(devices: readonly OwnedDevice[]): void {
    this.devices.clear();
    for (const device of devices) this.upsert(device);
    this.primed = true;
  }

  has(deviceId: string): boolean {
    return this.devices.has(deviceId);
  }

  // moves when the zone controller heard of a change to the device; secrets cached for it are stale from then on
  secretsRevOf(deviceId: string): number | undefined {
    return this.devices.get(deviceId)?.secrets_rev;
  }

  // Sorted so the rendered conf is byte-stable regardless of push ordering.
  list(): OwnedDevice[] {
    return [...this.devices.values()].sort((a, b) => a.device_id.localeCompare(b.device_id));
  }

  // returns whether anything changed, so callers log a settings change once rather than every snapshot
  setZoneConfig(config: AppliedZoneConfig): boolean {
    const changed = JSON.stringify(config) !== JSON.stringify(this.appliedZoneConfig);
    this.appliedZoneConfig = config;
    return changed;
  }

  // null until the zone controller forwards one: env and code defaults apply
  zoneConfig(): AppliedZoneConfig | null {
    return this.appliedZoneConfig;
  }

  // what the renderer sees: owned devices minus any an operator paused
  listMonitored(): OwnedDevice[] {
    const paused = new Set(this.appliedZoneConfig?.config.pausedDeviceIds ?? []);
    return this.list().filter((device) => !paused.has(device.device_id));
  }

  // false until a full snapshot lands: after a manager restart a lone diff push would render a partial conf.
  isPrimed(): boolean {
    return this.primed;
  }

  // the zone controller's tier floor; null until it has seen an outcome for the device
  tierOf(deviceId: string): MonitoringTier | null {
    return this.devices.get(deviceId)?.monitoring_tier ?? null;
  }
}
