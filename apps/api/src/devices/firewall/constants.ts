// Static, non-device firewall inputs: the port lists and the subnet sources of the host firewall plan —
// unlike subnets (read from the device's zone prefixes; see planner.ts), these have no data-model row.

import { Logger } from '@nestjs/common';
import { PrefixRole } from '@repo/database';
import { parseCidrSpan } from '@repo/utils';

/** Prefix role slugs that count as "zone controller networks" (allow + port-block src); sourced from the `PrefixRole` enum so it stays in lockstep with the schema. */
export const ZCTRL_NETWORK_ROLE_SLUGS: ReadonlySet<string> = new Set(Object.values(PrefixRole));

const logger = new Logger('FirewallConstants');

// Shortest accepted source prefix per family; wider ones (and any/0.0.0.0/0/::/0) would open the host to a large part of the internet.
const MIN_DATACENTER_PREFIX_V4 = 8;
const MIN_DATACENTER_PREFIX_V6 = 16;

/** True for a v4/v6 CIDR (`addr/len`, no zone id) whose length is not shorter than the family minimum. */
export function isAcceptableDatacenterCidr(entry: string): boolean {
  const span = parseCidrSpan(entry);
  if (span === null) return false;
  // parseCidrSpan validated the shape (address family, prefix length bounds, no zone IDs).
  // Enforce the additional minimum-prefix constraint to reject overly broad source ranges.
  const bits = Number(entry.split('/').at(-1));
  return span.version === 4 ? bits >= MIN_DATACENTER_PREFIX_V4 : bits >= MIN_DATACENTER_PREFIX_V6;
}

/** Parses the comma-separated env value; invalid entries are dropped with a value-free warning naming the entry index. */
export function parseDatacenterSubnets(raw: string | undefined, warn: (message: string) => void): string[] {
  const valid: string[] = [];
  (raw ?? '').split(',').forEach((v, rawIndex) => {
    const entry = v.trim();
    if (!entry) return;
    if (isAcceptableDatacenterCidr(entry)) valid.push(entry);
    else warn(`HYDRA_DATACENTER_SUBNETS entry ${rawIndex} is not an acceptable CIDR and was dropped`);
  });
  return valid;
}

/** Blanket-allowed Hydra datacenter source subnets; env-sourced (not hardcoded) so this module carries none of the company's real CIDRs, and empty by default for self-hosters. */
export const HYDRA_DATACENTER_SUBNETS: readonly string[] = parseDatacenterSubnets(
  process.env.HYDRA_DATACENTER_SUBNETS,
  (message) => logger.warn(message),
);

export const SSH_PORT = '22';

/** Ports opened to any source on non-zone-controller devices; zone controllers drop SSH from this list. */
export const PUBLIC_ACCESS_PORTS: readonly { port: string; comment: string }[] = [
  { port: SSH_PORT, comment: 'SSH access' },
];

/** Internal service ports denied from zone controller (primary/management) subnets on non-VPC networks; applied per containing prefix. */
export const NON_VPC_BLOCKED_PORTS: readonly { port: string; comment: string }[] = [
  { port: '8080', comment: 'UFM REST API Internal' },
  { port: '9001', comment: 'UFM Primary Telemetry' },
  { port: '9002', comment: 'UFM Secondary Telemetry' },
  { port: '9080', comment: 'UFM Web HTTP' },
  { port: '9443', comment: 'UFM Web HTTPS' },
];

/** Internal service ports denied from every VPC fabric subnet. Superset of the non-VPC list (adds CIFS/NetBIOS). */
export const VPC_INTERNAL_DENY_PORTS: readonly { port: string; comment: string }[] = [
  { port: '445', comment: 'CIFS/SMB' },
  { port: '139', comment: 'NetBIOS/SMB' },
  { port: '8080', comment: 'UFM REST API Internal' },
  { port: '9001', comment: 'UFM Primary Telemetry' },
  { port: '9002', comment: 'UFM Secondary Telemetry' },
  { port: '9080', comment: 'UFM Web HTTP' },
  { port: '9443', comment: 'UFM Web HTTPS' },
];

/** Subnets NATed out the upstream alongside the OOB subnet (VPC only). */
export const VPC_NAT_EXTRA_SUBNETS: readonly string[] = ['10.11.0.0/16'];

/** NetBird WireGuard listen port, opened on the upstream so peers can connect directly (VPC only). */
export const VPC_WIREGUARD_PORT = '51820';

/** systemd unit reapplying the VPC NAT rules at boot. */
export const VPC_NAT_SERVICE = 'hydra-bridge-nat';

/** UFM HA DRBD sync port (VPC only). */
export const VPC_DRBD_PORT = '7788';
