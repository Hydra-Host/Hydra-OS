import { InterfaceType, IpStatus } from '@repo/database';
import { OVERLAY_IFACE_NAME } from '../../common/netbird-overlay';
import type { DeviceContext, DeviceWithRelations } from '../device-context/device-context.types';

type DeviceInterface = DeviceWithRelations['interfaces'][number];
type InterfaceEligibilityFields = Pick<DeviceInterface, 'name' | 'type'>;

export interface AdditionalRoute {
  to: string;
  via: string;
  metric: number;
}

const EXCLUDED_NAME_LOWER = new Set([OVERLAY_IFACE_NAME, 'ipmi']);

// skips wt0/ipmi by name and virtual interfaces
export function isEligibleInterface(iface: InterfaceEligibilityFields): boolean {
  return !EXCLUDED_NAME_LOWER.has(iface.name.toLowerCase()) && iface.type !== InterfaceType.VIRTUAL;
}

const PUBLIC_NAMESERVERS = ['1.1.1.1', '8.8.8.8'];

// Hydra OS Live reaches zone controllers through the /etc/hosts its initrd ships with, so nameservers never need to be zone controllers
export function zoneNameservers(ctx: DeviceContext): string[] {
  const resolvers = ctx.device.zone?.dnsUpstreamResolvers ?? [];
  return resolvers.length > 0 ? resolvers : PUBLIC_NAMESERVERS;
}

export function stripMask(addressWithMask: string): string {
  const idx = addressWithMask.indexOf('/');
  return idx === -1 ? addressWithMask : addressWithMask.slice(0, idx);
}

export function extractMask(cidr: string): string {
  const idx = cidr.indexOf('/');
  return idx === -1 ? '' : cidr.slice(idx + 1);
}

// True iff `addressWithMask` is IPv4. Netplan rendering has no IPv6: the DeviceContextBuilder filters it in SQL,
// and this is the defense in depth for an IPv6 address that still reaches the planner.
export function isIpv4(addressWithMask: string): boolean {
  const host = stripMask(addressWithMask);
  return !host.includes(':');
}

export interface OwnHostIpsOptions {
  /** Keep only IPv4 addresses. */
  ipv4Only: boolean;
  /** Drop DEPRECATED addresses. */
  skipDeprecated: boolean;
}

/** The bare host addresses the device holds on any interface, narrowed by `opts`. */
export function ownHostIps(ctx: DeviceContext, opts: OwnHostIpsOptions): Set<string> {
  const hosts = ctx.device.interfaces
    .flatMap((iface) => iface.ipAddresses)
    .filter((ip) => !(opts.skipDeprecated && ip.status === IpStatus.DEPRECATED))
    .filter((ip) => !opts.ipv4Only || isIpv4(ip.address))
    .map((ip) => stripMask(ip.address));
  return new Set(hosts);
}
