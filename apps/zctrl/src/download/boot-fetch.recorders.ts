import {
  BOOT_MARKER_TTL_S,
  type DiscoveryFetchMarker,
  type DiscoveryIsoMarker,
} from '../common/redis/boot-markers.schema.js';
import type { RedisService } from '../common/redis/redis.service.js';
import type { PlanReader } from '../saga-framework/plan-manager-holder.js';
import { discoveryFetch, discoveryIso, normalizeDiscoveryMac } from '../wire/index.js';

export const DISCOVERY_FETCH_RECORDER = Symbol('DiscoveryFetchRecorder');

export type DiscoveryFetchRecorder = (jobId: string, mac: string, file: string) => Promise<void>;

export const DISCOVERY_ISO_RECORDER = Symbol('DiscoveryIsoRecorder');

export type DiscoveryIsoRecorder = (jobId: string) => Promise<void>;

type MarkerStore = Pick<RedisService, 'set'>;

export function buildDiscoveryFetchRecorder(redis: MarkerStore): DiscoveryFetchRecorder {
  return async (jobId, mac, file) => {
    const marker: DiscoveryFetchMarker = { atMs: Date.now(), file };
    await redis.set(discoveryFetch(normalizeDiscoveryMac(mac)), JSON.stringify(marker), BOOT_MARKER_TTL_S, jobId);
  };
}

// the iso request carries only the job id, so the plan names the device; an unknown job records nothing
export function buildDiscoveryIsoRecorder(redis: MarkerStore, plans: () => PlanReader | null): DiscoveryIsoRecorder {
  return async (jobId) => {
    const plan = await plans()?.getPlan(jobId);
    if (!plan) return;
    const marker: DiscoveryIsoMarker = { atMs: Date.now() };
    await redis.set(discoveryIso(String(plan.device_id)), JSON.stringify(marker), BOOT_MARKER_TTL_S, jobId);
  };
}
