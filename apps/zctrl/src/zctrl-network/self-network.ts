import { isIPv4 } from 'node:net';
import { type NetworkInterfaceInfo, networkInterfaces } from 'node:os';

import { intToIpv4, ipv4ToInt, isRoutableUnicastIpv4, networkBase } from '@repo/utils';

export interface NetworkInterface {
  name: string;
  ip: string;
  netmask: string;
  prefix: number;
  network: string;
  isPrimary: boolean;
  interfaceType: string;
}

export function classifyInterfaceType(name: string): string {
  if (name.startsWith('eth') || name.startsWith('ens') || name.startsWith('enp')) return 'physical';
  if (name.startsWith('docker') || name.startsWith('br-')) return 'container';
  return 'other';
}

export function discoverIpv4Interfaces(
  enumerate: () => NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces,
): NetworkInterface[] {
  const interfaces: NetworkInterface[] = [];
  for (const [name, entries] of Object.entries(enumerate())) {
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4') continue;
      const ip = entry.address;
      const prefix = prefixFromNetmask(entry.netmask);
      if (prefix === null || !isRoutableUnicastIpv4(ip)) continue;
      interfaces.push({
        name,
        ip,
        netmask: entry.netmask,
        prefix,
        network: ipv4NetworkCidr(ip, prefix),
        isPrimary: interfaces.length === 0,
        interfaceType: classifyInterfaceType(name),
      });
    }
  }
  return interfaces;
}

const NON_CLIENT_FACING_PREFIXES = ['lo', 'docker', 'br-', 'veth', 'cni', 'flannel', 'tun', 'wt', 'ipmi'];

export interface SelfInterfaceOptions {
  clientFacingOnly?: boolean;
}

export interface SelfPrimaryInterface {
  ip: string;
  netmask: string;
  prefix: number;
  network: string;
  broadcast: string;
}

export interface PoolRange {
  rangeStart: string;
  rangeEnd: string;
}

export function isClientFacingName(name: string): boolean {
  return !NON_CLIENT_FACING_PREFIXES.some((prefix) => name.toLowerCase().startsWith(prefix));
}

export function selfInterfaces(
  opts: SelfInterfaceOptions = {},
  discover: () => NetworkInterface[] = discoverIpv4Interfaces,
): NetworkInterface[] {
  const all = discover();
  if (!opts.clientFacingOnly) return all;
  const filtered = all.filter((iface) => isClientFacingName(iface.name));
  return filtered.map((iface, index) => ({ ...iface, isPrimary: index === 0 }));
}

export function resolveServiceInterfaces(
  discover: () => NetworkInterface[] = discoverIpv4Interfaces,
): NetworkInterface[] {
  return selfInterfaces({ clientFacingOnly: true }, discover);
}

export function selfPrimary(
  opts: SelfInterfaceOptions = {},
  discover: () => NetworkInterface[] = discoverIpv4Interfaces,
): SelfPrimaryInterface | null {
  const interfaces = selfInterfaces(opts, discover);
  const primary = interfaces.find((iface) => iface.isPrimary) ?? interfaces[0];
  if (!primary) return null;
  const broadcast = ipv4Broadcast(primary.ip, primary.prefix);
  if (broadcast === null) return null;
  return {
    ip: primary.ip,
    netmask: primary.netmask,
    prefix: primary.prefix,
    network: primary.network,
    broadcast,
  };
}

export function deriveDefaultPool(primary: SelfPrimaryInterface): PoolRange | null {
  if (primary.prefix !== 24) return null;
  const ipInt = ipv4ToInt(primary.ip);
  if (ipInt === null) return null;
  const mask = (0xffffffff << (32 - 24)) >>> 0;
  const network = (ipInt & mask) >>> 0;
  const broadcast = (network | (~mask >>> 0)) >>> 0;
  return {
    rangeStart: intToIpv4((network + 1) >>> 0),
    rangeEnd: intToIpv4((broadcast - 1) >>> 0),
  };
}

function ipv4Broadcast(addr: string, prefix: number): string | null {
  const ipInt = ipv4ToInt(addr);
  if (ipInt === null) return null;
  if (prefix === 0) return '255.255.255.255';
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  const network = (ipInt & mask) >>> 0;
  const broadcast = (network | (~mask >>> 0)) >>> 0;
  return intToIpv4(broadcast);
}

function ipv4NetworkCidr(addr: string, prefix: number): string {
  const network = networkBase(`${addr}/${prefix}`);
  if (network === null) return `${addr}/${prefix}`;
  return `${intToIpv4(network)}/${prefix}`;
}

function prefixFromNetmask(netmask: string): number | null {
  if (!isIPv4(netmask)) return null;
  const value = ipv4ToInt(netmask);
  if (value === null) return null;
  if (value === 0) return 0;
  const inverted = (~value >>> 0) + 1;
  if ((inverted & (inverted - 1)) !== 0) return null;
  let prefix = 0;
  let probe = value;
  while (probe !== 0) {
    prefix += probe & 1;
    probe >>>= 1;
  }
  return prefix;
}
