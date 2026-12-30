import { ipInCidr, ipv4ToInt } from '@repo/utils';

import { stripV4MappedPrefix } from './ipv4-mapped.js';

const PRIVATE_IPV4_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x0a000000, 0x0affffff],
  [0xac100000, 0xac1fffff],
  [0xc0a80000, 0xc0a8ffff],
  [0x7f000000, 0x7fffffff],
];

export function isPrivateIpv4(address: string): boolean {
  const value = ipv4ToInt(address);
  if (value === null) return false;
  return PRIVATE_IPV4_RANGES.some(([lo, hi]) => value >= lo && value <= hi);
}

export function isDeviceNetworkSource(address: string, servedCidrs: readonly string[]): boolean {
  const normalized = stripV4MappedPrefix(address);
  if (normalized === '') return false;
  if (normalized === '::1') return true;
  if (isPrivateIpv4(normalized)) return true;
  return servedCidrs.some((cidr) => ipInCidr(normalized, cidr));
}
