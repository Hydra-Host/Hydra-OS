import type { DiscoveryFlavor, KernelNetworkMode } from '@repo/utils';

import type { BootHandoff } from '../common/redis/boot-markers.schema';
import type { DeviceRecord } from '../device-record/device-record.schema';
import type { TokenBearingQuery } from '../device-record/token-bearing-guard';

import type { RenderRequest } from './ipxe-renderer.helpers';

export const NIL_DEVICE_ID = '00000000-0000-0000-0000-000000000000';

export type ResolveOutcomeKind = 'UNKNOWN' | 'KNOWN_RECORD_MISSING';

export type ResolveResult = ResolveOutcomeKind | DeviceRecord;

export type ScriptKind = 'discovery' | 'disk' | 'unknown' | 'retry' | 'custom';

export interface RendererCall {
  method:
    | 'render_discovery'
    | 'render_disk'
    | 'render_unknown'
    | 'render_retry'
    | 'render_custom'
    | 'inventory_trigger';
  kwargs: Record<string, unknown>;
}

export interface RendererSpy {
  render_discovery(args: Record<string, unknown>): Promise<string>;
  render_disk(args: Record<string, unknown>): Promise<string>;
  render_unknown(args: Record<string, unknown>): Promise<string>;
  render_retry(args?: Record<string, unknown>): Promise<string>;
  render_custom(args: Record<string, unknown>): Promise<string>;
}

export interface InventoryTriggerLogger {
  warn(message: string, meta?: Record<string, unknown>): void | Promise<void>;
}

// mode is 'static' exactly when params is non-empty; the builder decides dhcp against dhcp-fallback from the netplan
export interface KernelNetworkPlan {
  params: string[];
  mode: KernelNetworkMode;
}

export const NO_KERNEL_NETWORK: KernelNetworkPlan = { params: [], mode: 'dhcp' };

export interface PendingDeviceFacts {
  mac: string;
  ip: string;
  manufacturer: string;
  ipmi_mac: string;
  ipmi_ip: string;
  ipmi_tag: string;
  serial: string;
  board_serial: string;
  chassis_serial: string;
  system_uuid: string;
  platform: string;
  buildarch: string;
}

export interface RenderForRecordContext {
  record: ResolveResult;
  request: RenderRequest;
  jobId: string;
  clientIp?: string;
  // only a caller that the binding check let through may start an inventory run; unset means no
  inventoryAllowed?: boolean;
  pendingRegistered?: boolean;
  discoveryPlatformSlug?: string;
  discoveryFlavors: readonly DiscoveryFlavor[];
  redisIpxeUrl?: string | null;
  redisIpxeUrlLookup?: (deviceId: string, jobId: string) => Promise<string | null>;
  mayServeToken?: (query: TokenBearingQuery, jobId: string) => Promise<boolean>;
  liveOsOverrideLookup?: (normalizedMac: string, jobId: string) => Promise<string | null>;
  renderer: RendererSpy;
  triggerInventoryCollection?: (deviceId: string, jobId: string) => Promise<string | null>;
  getKernelNetworkParams?: (record: DeviceRecord, jobId: string) => Promise<KernelNetworkPlan> | KernelNetworkPlan;
  onHandoff?: (handoff: BootHandoff) => void;
  events?: RendererCall[];
  inventoryTriggerLogger?: InventoryTriggerLogger;
}
