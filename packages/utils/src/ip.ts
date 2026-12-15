import { isIpv4 } from './ipv4';

export type IpVersion = 4 | 6;

/** An inclusive [first, last] range of addresses as bigints, tagged by family. */
export interface IpSpan {
  version: IpVersion;
  first: bigint;
  last: bigint;
}

const V4_MAX_PREFIX = 32;
const V6_MAX_PREFIX = 128;

function ipv4ToBigInt(address: string): bigint | null {
  if (!isIpv4(address)) return null;
  return address.split('.').reduce((acc, octet) => (acc << 8n) + BigInt(Number(octet)), 0n);
}

function ipv6GroupsToBigInt(groups: string[]): bigint | null {
  if (groups.length !== 8) return null;
  let result = 0n;
  for (const group of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
    result = (result << 16n) + BigInt(parseInt(group, 16));
  }
  return result;
}

function ipv6ToBigInt(value: string): bigint | null {
  if (!value.includes(':')) return null;
  if (value.includes('%')) return null; // reject scoped/zone ids
  if (value.indexOf('::') !== value.lastIndexOf('::')) return null; // at most one '::'

  let text = value;

  // Trailing embedded IPv4 (e.g. ::ffff:192.0.2.1) → its two 16-bit hex groups.
  if (text.includes('.')) {
    const lastColon = text.lastIndexOf(':');
    if (lastColon === -1) return null;
    const embedded = ipv4ToBigInt(text.slice(lastColon + 1));
    if (embedded === null) return null;
    const hi = (embedded >> 16n) & 0xffffn;
    const lo = embedded & 0xffffn;
    text = `${text.slice(0, lastColon + 1)}${hi.toString(16)}:${lo.toString(16)}`;
  }

  if (text.includes('::')) {
    const [head, tail] = text.split('::');
    const headGroups = head ? head.split(':') : [];
    const tailGroups = tail ? tail.split(':') : [];
    // '::' must stand in for at least one all-zero group, so ≤ 7 may be explicit.
    if (headGroups.length + tailGroups.length > 7) return null;
    const fill = Array<string>(8 - headGroups.length - tailGroups.length).fill('0');
    return ipv6GroupsToBigInt([...headGroups, ...fill, ...tailGroups]);
  }

  return ipv6GroupsToBigInt(text.split(':'));
}

export function isValidIpv6(value: string): boolean {
  return ipv6ToBigInt(value) !== null;
}

/** Parse a single IPv4/IPv6 address into a one-address span, or null if invalid. */
export function parseIpAddress(value: string): IpSpan | null {
  const trimmed = value.trim();
  const v4 = ipv4ToBigInt(trimmed);
  if (v4 !== null) return { version: 4, first: v4, last: v4 };
  const v6 = ipv6ToBigInt(trimmed);
  if (v6 !== null) return { version: 6, first: v6, last: v6 };
  return null;
}

/** Parse an IPv4/IPv6 CIDR into its inclusive network span, or null if invalid. The prefix must be canonical (no leading zeros). Named parseCidrSpan to stay co-importable with the {base, prefix} parseCidr in ipv4.ts. */
export function parseCidrSpan(value: string): IpSpan | null {
  const slash = value.indexOf('/');
  if (slash === -1) return null;
  const address = value.slice(0, slash);
  const lengthText = value.slice(slash + 1);
  // A leading zero is rejected: some tools read "/032" as octal, so the text is not what the number says.
  if (!/^(0|[1-9]\d{0,2})$/.test(lengthText)) return null;
  const length = parseInt(lengthText, 10);

  const v4 = ipv4ToBigInt(address);
  if (v4 !== null) return spanFromCidr(4, v4, length, V4_MAX_PREFIX);
  const v6 = ipv6ToBigInt(address);
  if (v6 !== null) return spanFromCidr(6, v6, length, V6_MAX_PREFIX);
  return null;
}

function spanFromCidr(version: IpVersion, value: bigint, prefixLength: number, maxPrefix: number): IpSpan | null {
  if (prefixLength < 0 || prefixLength > maxPrefix) return null;
  const hostBits = BigInt(maxPrefix - prefixLength);
  const first = (value >> hostBits) << hostBits;
  const last = first | ((1n << hostBits) - 1n);
  return { version, first, last };
}
