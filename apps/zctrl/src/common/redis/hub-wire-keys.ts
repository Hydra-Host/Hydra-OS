import { canonicalMac } from '@repo/utils';

export type DeviceId = string;

export function netplanConfig(deviceId: DeviceId, phase: string): string {
  if (phase !== 'live' && phase !== 'deploy') {
    throw new Error(`invalid netplan phase: ${phase}`);
  }
  return `device:${deviceId}:config:netplan:${phase}`;
}

export function deviceRecord(deviceId: DeviceId): string {
  return `device:${deviceId}:device_record`;
}

export function deviceLookup(kind: string, value: string): string {
  return `device:lookup:${kind}:${value}`;
}

export function devicePointers(deviceId: DeviceId): string {
  return `device:${deviceId}:pointers`;
}

export function normalizeMacForLookup(value: string): string {
  return value.replaceAll(':', '-').toLowerCase();
}

export function deviceDeployToken(deviceId: DeviceId): string {
  return `device:${deviceId}:deploy_token`;
}

export function deviceSecret(deviceId: DeviceId, purpose: string, kind: string): string {
  return `device:${deviceId}:secrets:${purpose.toLowerCase()}:${kind.toLowerCase()}`;
}

export function deviceTelemetryPattern(): string {
  return 'device:*:telemetry';
}

export function rescueSshPubKeys(deviceId: DeviceId): string {
  return `device:${deviceId}:rescue:ssh_pub_keys`;
}

export function deviceIpxeUrl(deviceId: DeviceId): string {
  return `device:${deviceId}:config:ipxe_url`;
}

// The one mac form both boot-trail keys use. The non-48-bit fallback stays because the result is a live
// Redis key suffix: a malformed mac still has to key deterministically rather than collapse to one bucket.
export function normalizeDiscoveryMac(mac: string): string {
  return canonicalMac(mac) ?? mac.replace(/[-.]/g, ':').toLowerCase();
}

export function discoveryPending(normalizedMac: string): string {
  return `discovery:pending:${normalizedMac}`;
}

export function discoveryPendingPattern(): string {
  return 'discovery:pending:*';
}

// Written on every /api/chain hit, known device or not; discovery:pending stays unknown-only
// because the hub creates placeholders from it.
export function ipxeChainHit(normalizedMac: string): string {
  return `ipxe:chain:${normalizedMac}`;
}

export function ipxeChainHitPattern(): string {
  return 'ipxe:chain:*';
}

// Written when iPXE reports it gave up chaining, so a wait step can tell a dead chainloader from a slow boot.
export function ipxeGiveup(normalizedMac: string): string {
  return `ipxe:giveup:${normalizedMac}`;
}

// The first kernel or initrd fetch after the chain; the chain script passes the mac as a query parameter.
export function discoveryFetch(normalizedMac: string): string {
  return `discovery:fetch:${normalizedMac}`;
}

// Keyed by device because the iso fetch carries a job id, not a mac; the plan resolves the device.
export function discoveryIso(deviceId: DeviceId): string {
  return `discovery:iso:${deviceId}`;
}

export function liveContact(ip: string): string {
  return `live:contact:${ip}`;
}

// Keyed by the discovery token's mac, which this host minted into the initrd it served; never by the peer address.
export function liveSession(normalizedMac: string): string {
  return `live:session:${normalizedMac}`;
}

export function dhcpPxeDecision(normalizedMac: string): string {
  return `dhcp:pxe:${normalizedMac}`;
}

export function dhcpPxeDecisionPattern(): string {
  return 'dhcp:pxe:*';
}

export function deviceDiscoveryCollector(deviceId: DeviceId, field: string): string {
  return `device:${deviceId}:discovery:${field}`;
}

export function deviceDiscoveryPattern(deviceId: DeviceId): string {
  return `device:${deviceId}:discovery:*`;
}

export function deviceHealth(deviceId: DeviceId): string {
  return `device-health:${deviceId}`;
}

export function dhcpLease(ip: string): string {
  return `dhcp:lease:${ip}`;
}

export function dhcpLeasePattern(): string {
  return 'dhcp:lease:*';
}

// Marker the hub writes to evict a lease from a *running* engine: the engine only re-reads the
// store on hydrate, so deleting dhcp:lease:<ip> alone leaves the address held in memory.
export function dhcpLeaseRevoke(ip: string): string {
  return `dhcp:lease-revoke:${ip}`;
}

export function dhcpLeaseRevokePattern(): string {
  return 'dhcp:lease-revoke:*';
}

export function vrrpConfigScanPattern(): string {
  return 'prefix:*:config:vrrp';
}

// Written by the hub (apps/api/src/common/redis/redis-keys.ts dhcpConfig()); the spoke only
// SCAN-discovers, never point-reads by id, so there's no unprefixed-key builder to mirror.
export function dhcpConfigScanPattern(): string {
  return 'prefix:*:config:dhcp';
}

// Zone-global DNS config key (no zone suffix — the spoke's Redis is already zone-prefixed).
export function dnsZoneConfigKey(): string {
  return 'config:dns';
}

// Zone-global DHCP runtime-tuning key (hub: DHCP_ZONE_CONFIG_KEY).
export function dhcpZoneConfigKey(): string {
  return 'config:dhcp';
}

export function dnsPrefixConfigScanPattern(): string {
  return 'prefix:*:config:dns';
}

export function jobLogs(jobId: string): string {
  return `job:logs:${jobId}`;
}

// Zone-relative: RedisService prepends the zone prefix, so the hub reads
// `{zone}:results:work:data:{ref}` using the payload's zone_prefix.
export function resultsWorkData(refId: string): string {
  return `results:work:data:${refId}`;
}
