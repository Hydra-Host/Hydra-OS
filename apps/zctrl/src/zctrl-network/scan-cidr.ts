import { isIP } from 'node:net';

import { ipv4ToInt } from '@repo/utils';

interface ParsedV4Network {
  family: 4;
  networkInt: number;
  prefix: number;
}

interface ParsedV6Network {
  family: 6;
  bits: string;
  prefix: number;
}

type ParsedNetwork = ParsedV4Network | ParsedV6Network;

function expandIpv6(addr: string): string | null {
  if (addr.includes('.')) return null;
  const hasDouble = addr.includes('::');
  const partsRaw = addr.split('::');
  if (partsRaw.length > 2) return null;
  if (!hasDouble) {
    const groups = addr.split(':');
    if (groups.length !== 8) return null;
    return groups.map((g) => g.padStart(4, '0')).join(':');
  }
  const left = partsRaw[0] === '' ? [] : (partsRaw[0] ?? '').split(':');
  const right = partsRaw[1] === '' ? [] : (partsRaw[1] ?? '').split(':');
  const fillCount = 8 - left.length - right.length;
  if (fillCount < 0) return null;
  const filled = new Array<string>(fillCount).fill('0000');
  const groups = [...left, ...filled, ...right];
  if (groups.length !== 8) return null;
  return groups.map((g) => (g === '' ? '0000' : g.padStart(4, '0'))).join(':');
}

function ipv6ToBits(addr: string): string | null {
  const expanded = expandIpv6(addr);
  if (expanded === null) return null;
  let bits = '';
  for (const group of expanded.split(':')) {
    const num = Number.parseInt(group, 16);
    if (!Number.isInteger(num) || num < 0 || num > 0xffff) return null;
    bits += num.toString(2).padStart(16, '0');
  }
  return bits;
}

export function tryParseCidr(value: string): ParsedNetwork | null {
  const slash = value.indexOf('/');
  const host = slash === -1 ? value : value.slice(0, slash);
  const family = isIP(host);
  if (family === 0) return null;

  if (family === 4) {
    let prefix: number;
    if (slash === -1) {
      prefix = 32;
    } else {
      const prefixStr = value.slice(slash + 1);
      if (!/^\d+$/.test(prefixStr)) return null;
      prefix = Number.parseInt(prefixStr, 10);
      if (prefix < 0 || prefix > 32) return null;
    }
    const hostInt = ipv4ToInt(host);
    if (hostInt === null) return null;
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    const networkInt = (hostInt & mask) >>> 0;
    return { family: 4, networkInt, prefix };
  }

  let prefix: number;
  if (slash === -1) {
    prefix = 128;
  } else {
    const prefixStr = value.slice(slash + 1);
    if (!/^\d+$/.test(prefixStr)) return null;
    prefix = Number.parseInt(prefixStr, 10);
    if (prefix < 0 || prefix > 128) return null;
  }
  const bits = ipv6ToBits(host);
  if (bits === null) return null;
  const networkBits = bits.slice(0, prefix).padEnd(128, '0');
  return { family: 6, bits: networkBits, prefix };
}

export function cidrContains(network: ParsedNetwork, addr: string): boolean {
  const family = isIP(addr);
  if (family === 0 || family !== network.family) return false;
  if (network.family === 4) {
    const addrInt = ipv4ToInt(addr);
    if (addrInt === null) return false;
    if (network.prefix === 0) return true;
    const mask = (0xffffffff << (32 - network.prefix)) >>> 0;
    return (addrInt & mask) >>> 0 === network.networkInt;
  }
  const addrBits = ipv6ToBits(addr);
  if (addrBits === null) return false;
  return addrBits.slice(0, network.prefix) === network.bits.slice(0, network.prefix);
}
