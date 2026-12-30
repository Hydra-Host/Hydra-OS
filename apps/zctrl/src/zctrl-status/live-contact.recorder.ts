import { canonicalMac } from '@repo/utils';

import type { LiveSessionRecorderPort } from '@repo/agent-channel-server';
import {
  BOOT_MARKER_TTL_S,
  type LiveContactMarker,
  type LiveSessionMarker,
} from '../common/redis/boot-markers.schema.js';
import { liveKernelIp } from '../common/redis/redis-keys.js';
import type { RedisService } from '../common/redis/redis.service.js';
import { ipxeChainHit, liveContact, liveSession } from '../wire/index.js';

export const LIVE_CONTACT_RECORDER = Symbol('LiveContactRecorder');

export type LiveContactRecorder = (ip: string) => Promise<void>;

// only a static kernel ip the chain rendered or an address the zone controller leased to a non-pxe client
// counts: a nat or the zone controller's own probes never record contact
export function buildLiveContactRecorder(redis: Pick<RedisService, 'exists' | 'set'>): LiveContactRecorder {
  return async (ip) => {
    if (!(await redis.exists(liveKernelIp(ip)))) return;
    const marker: LiveContactMarker = { atMs: Date.now() };
    await redis.set(liveContact(ip), JSON.stringify(marker), BOOT_MARKER_TTL_S);
  };
}

// the discovery id is the mac the zone controller minted the token for; only a boot this zone controller
// chained counts
export function buildLiveSessionRecorder(redis: Pick<RedisService, 'exists' | 'set'>): LiveSessionRecorderPort {
  return async (discoveryId, peerIp) => {
    const mac = canonicalMac(discoveryId);
    if (mac === null || !(await redis.exists(ipxeChainHit(mac)))) return;
    const marker: LiveSessionMarker = { atMs: Date.now(), peerIp };
    await redis.set(liveSession(mac), JSON.stringify(marker), BOOT_MARKER_TTL_S);
  };
}
