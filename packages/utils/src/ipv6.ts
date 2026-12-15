import { ipv4ToInt } from './ipv4';

// Stricter than parseIpv6: the IPAM range and BGP prefix-list validators reject a dotted tail and zone ids.
export function ipv6ToBigInt(address: string): bigint | null {
  if (address.includes('.') || address.includes('%')) return null;
  const parsed = parseIpv6(address);
  return parsed === null ? null : parsed.groups.reduce((acc, group) => (acc << 16n) + BigInt(group), 0n);
}

export interface ParsedIpv6 {
  groups: readonly number[];
  zoneId: string | null;
}

const HEX_GROUP = /^[0-9a-fA-F]{1,4}$/;
// node:net's zone-id character set
const ZONE_ID = /^[0-9A-Za-z.:-]+$/;

function parseHexGroups(text: string): number[] | null {
  const groups = text.split(':');
  if (!groups.every((group) => HEX_GROUP.test(group))) return null;
  return groups.map((group) => Number.parseInt(group, 16));
}

function parseDottedTail(text: string): number[] | null {
  const value = ipv4ToInt(text);
  return value === null ? null : [value >>> 16, value & 0xffff];
}

/** Accepts exactly what node:net isIPv6 accepts, including zone ids and a dotted IPv4 tail. */
export function parseIpv6(address: string): ParsedIpv6 | null {
  let text = address;
  let zoneId: string | null = null;
  const percent = text.indexOf('%');
  if (percent !== -1) {
    zoneId = text.slice(percent + 1);
    if (!ZONE_ID.test(zoneId)) return null;
    text = text.slice(0, percent);
  }

  let tail: number[] = [];
  if (text.includes('.')) {
    const lastColon = text.lastIndexOf(':');
    if (lastColon === -1) return null;
    const dotted = parseDottedTail(text.slice(lastColon + 1));
    if (dotted === null) return null;
    tail = dotted;
    text = text.endsWith('::', lastColon + 1) ? text.slice(0, lastColon + 1) : text.slice(0, lastColon);
  }

  const halves = text.split('::');
  if (halves.length > 2) return null;

  if (halves.length === 1) {
    const groups = parseHexGroups(text);
    if (groups === null || groups.length + tail.length !== 8) return null;
    return { groups: [...groups, ...tail], zoneId };
  }

  const [left = '', right = ''] = halves;
  const leftGroups = left === '' ? [] : parseHexGroups(left);
  const rightGroups = right === '' ? [] : parseHexGroups(right);
  if (leftGroups === null || rightGroups === null) return null;
  const missing = 8 - leftGroups.length - rightGroups.length - tail.length;
  if (missing < 1) return null;
  return { groups: [...leftGroups, ...Array<number>(missing).fill(0), ...rightGroups, ...tail], zoneId };
}

/** node:net isIPv6 parity, zone ids included; the stricter isValidIpv6 rejects zone ids and ipv6ToBigInt also a dotted tail. */
export function isIpv6(address: string): boolean {
  return parseIpv6(address) !== null;
}
