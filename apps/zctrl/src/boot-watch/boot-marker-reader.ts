import { canonicalMac, uuidVariants, type TrailPxeOutcome } from '@repo/utils';

import {
  dhcpPxeDecisionHashSchema,
  discoveryPendingHashSchema,
  ipxeChainMarkerSchema,
  ipxeGiveupMarkerSchema,
  PENDING_DEVICE_TTL_S,
  type DiscoveryPendingHash,
  type IpxeChainMarker,
  type IpxeGiveupMarker,
} from '../common/redis/boot-markers.schema';
import type { RedisService } from '../common/redis/redis.service';
import { deviceRecordSchema, isPlaceholder } from '../device-record/device-record.schema';
import { lookupKey } from '../device-record/device-record.service';
import {
  listChainMarkers,
  readJson,
  readLiveEvidence,
  type BootMarkerStore,
  type LiveCauseTarget,
  type LiveEvidence,
  type LiveEvidenceMemo,
  type RecordedBoot,
} from '../hydraos-live/live-cause.diagnostic';
import {
  atomEnvelopeOkSchema,
  deviceRecord,
  dhcpPxeDecision,
  dhcpPxeDecisionPattern,
  discoveryPending,
  discoveryPendingPattern,
  ipxeChainHit,
  ipxeGiveup,
} from '../wire';

export type { BootMarkerStore, RecordedBoot } from '../hydraos-live/live-cause.diagnostic';

export type BootMarkerStoreWithWrite = BootMarkerStore & Pick<RedisService, 'hset'>;

export interface DhcpDecision {
  outcome: TrailPxeOutcome;
  atMs: number;
  mode: 'PROXY' | 'AUTHORITATIVE' | null;
}

export interface RecordedDevice {
  deviceId: string;
  placeholder: boolean;
}

const DHCP_KEY_PREFIX = dhcpPxeDecision('');

// a failed or malformed envelope reads as no record: the zone controller would not boot the machine as
// that device either
const deviceRecordAtomSchema = atomEnvelopeOkSchema
  .extend({ value: deviceRecordSchema })
  .transform((envelope) => envelope.value);

export class BootMarkerReader {
  constructor(private readonly store: BootMarkerStoreWithWrite) {}

  async readDhcpDecision(mac: string): Promise<DhcpDecision | null> {
    return parseDhcpDecision(await this.store.hgetall(dhcpPxeDecision(mac)));
  }

  readChain(mac: string): Promise<IpxeChainMarker | null> {
    return readJson(this.store, ipxeChainHit(mac), ipxeChainMarkerSchema);
  }

  readGiveup(mac: string): Promise<IpxeGiveupMarker | null> {
    return readJson(this.store, ipxeGiveup(mac), ipxeGiveupMarkerSchema);
  }

  async readPending(mac: string): Promise<DiscoveryPendingHash | null> {
    const hash = await this.store.hgetall(discoveryPending(mac));
    if (Object.keys(hash).length === 0) return null;
    const parsed = discoveryPendingHashSchema.safeParse(hash);
    return parsed.success ? parsed.data : null;
  }

  // an smbios-supplied ipmi_ip wins; the pending ttl keeps a key that expired between read and write from becoming immortal
  async tiePendingToBmc(mac: string, bmcIp: string): Promise<void> {
    const pending = await this.readPending(mac);
    if (pending === null || (pending.ipmi_ip ?? '') !== '') return;
    await this.store.hset(discoveryPending(mac), { ipmi_ip: bmcIp }, PENDING_DEVICE_TTL_S);
  }

  async findBootsSince(sinceMs: number): Promise<RecordedBoot[]> {
    return (await listChainMarkers(this.store)).filter((boot) => boot.marker.atMs >= sinceMs);
  }

  // a chain marker names the device the zone controller resolved for its mac, so a known device's earlier
  // boots yield its macs
  async findChainedMacsForDevice(deviceId: string): Promise<string[]> {
    const boots = await this.findBootsSince(0);
    return boots.filter((boot) => boot.marker.deviceId === deviceId).map((boot) => boot.mac);
  }

  // the pending hash carries the bmc address ipxe read from smbios: the one fact tying a host mac to a bmc the hub does not know yet
  async findPendingMacsForBmc(bmcIp: string): Promise<string[]> {
    const macs: string[] = [];
    for (const key of await this.store.scan(discoveryPendingPattern())) {
      const parsed = discoveryPendingHashSchema.safeParse(await this.store.hgetall(key));
      if (!parsed.success || parsed.data.ipmi_ip !== bmcIp) continue;
      const mac = parsed.data.mac === undefined ? null : canonicalMac(parsed.data.mac);
      if (mac !== null && !macs.includes(mac)) macs.push(mac);
    }
    return macs;
  }

  // only boots since sinceMs count, so a record left by an earlier power cycle cannot attribute this one
  async findPendingMacsForSystemUuid(uuid: string, sinceMs: number): Promise<string[]> {
    const macs: string[] = [];
    for (const boot of await this.findBootsSince(sinceMs)) {
      const pending = await this.readPending(boot.mac);
      if (pending !== null && pendingNamesSystemUuid(pending, uuid)) macs.push(boot.mac);
    }
    return macs;
  }

  async findDhcpMacsSince(sinceMs: number): Promise<string[]> {
    const macs: string[] = [];
    for (const key of await this.store.scan(dhcpPxeDecisionPattern())) {
      const decision = parseDhcpDecision(await this.store.hgetall(key));
      if (decision !== null && decision.atMs >= sinceMs) macs.push(key.slice(DHCP_KEY_PREFIX.length));
    }
    return macs;
  }

  async readRecordedDevice(deviceId: string): Promise<RecordedDevice | null> {
    const record = await readJson(this.store, deviceRecord(deviceId), deviceRecordAtomSchema);
    return record === null ? null : { deviceId: record.id, placeholder: isPlaceholder(record) };
  }

  // both uuid byte orders are tried; a pointer whose record is gone is no claim, since the render-on-miss re-resolves it
  async findClaim(systemUuid: string): Promise<RecordedDevice | null> {
    for (const variant of uuidVariants(systemUuid)) {
      const deviceId = await this.store.get(lookupKey('system_uuid', variant));
      if (deviceId === null || deviceId === '') continue;
      const recorded = await this.readRecordedDevice(deviceId);
      if (recorded !== null) return recorded;
    }
    return null;
  }

  readLiveEvidence(target: LiveCauseTarget, sinceMs: number, memo: LiveEvidenceMemo): Promise<LiveEvidence> {
    return readLiveEvidence(this.store, target, sinceMs, memo);
  }
}

// ipxe prints the uuid as firmware stored it, so the record is canonicalized before it meets the variants of the saga's uuid
export function pendingNamesSystemUuid(pending: DiscoveryPendingHash, systemUuid: string | null): boolean {
  if (systemUuid === null || pending.system_uuid === undefined) return false;
  const recorded = uuidVariants(pending.system_uuid)[0];
  return recorded !== undefined && uuidVariants(systemUuid).includes(recorded);
}

function parseDhcpDecision(hash: Record<string, string>): DhcpDecision | null {
  if (Object.keys(hash).length === 0) return null;
  const parsed = dhcpPxeDecisionHashSchema.safeParse(hash);
  if (!parsed.success) return null;
  return { outcome: parsed.data.outcome, atMs: Number(parsed.data.at), mode: parsed.data.mode ?? null };
}
