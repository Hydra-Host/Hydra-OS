import { isIP } from 'node:net';

function ipv4ToNumber(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let result = 0;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    result = result * 256 + n;
  }
  return result;
}

function inIpv4Range(ip: string, start: string, end: string): boolean {
  const n = ipv4ToNumber(ip);
  const s = ipv4ToNumber(start);
  const e = ipv4ToNumber(end);
  if (n === null || s === null || e === null) return false;
  return n >= s && n <= e;
}

const IPV4_BLOCKED_EXCEPTIONS = new Set(['192.0.0.9', '192.0.0.10']);

function ipv4IsBlockedForSsrf(ip: string): boolean {
  if (IPV4_BLOCKED_EXCEPTIONS.has(ip)) return false;
  if (inIpv4Range(ip, '127.0.0.0', '127.255.255.255')) return true;
  if (inIpv4Range(ip, '10.0.0.0', '10.255.255.255')) return true;
  if (inIpv4Range(ip, '172.16.0.0', '172.31.255.255')) return true;
  if (inIpv4Range(ip, '192.168.0.0', '192.168.255.255')) return true;
  if (inIpv4Range(ip, '169.254.0.0', '169.254.255.255')) return true;
  if (inIpv4Range(ip, '0.0.0.0', '0.255.255.255')) return true;
  if (inIpv4Range(ip, '192.0.0.0', '192.0.0.255')) return true;
  if (inIpv4Range(ip, '192.0.2.0', '192.0.2.255')) return true;
  if (inIpv4Range(ip, '198.18.0.0', '198.19.255.255')) return true;
  if (inIpv4Range(ip, '198.51.100.0', '198.51.100.255')) return true;
  if (inIpv4Range(ip, '203.0.113.0', '203.0.113.255')) return true;
  if (inIpv4Range(ip, '240.0.0.0', '255.255.255.255')) return true;
  return false;
}

function isOctetQuad(nums: number[]): nums is [number, number, number, number] {
  return nums.length === 4 && nums.every((n) => Number.isInteger(n) && n >= 0 && n <= 255);
}

function ipv6ToBigInt(ip: string): bigint | null {
  const lower = ip.toLowerCase();
  const pctIdx = lower.indexOf('%');
  const bare = pctIdx >= 0 ? lower.slice(0, pctIdx) : lower;
  const parts = bare.split('::');
  if (parts.length > 2) return null;
  const left = parts[0] ? parts[0].split(':') : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(':') : [];

  const lastRight = right[right.length - 1];
  if (lastRight !== undefined && lastRight.includes('.')) {
    const nums = lastRight.split('.').map((s) => Number(s));
    if (!isOctetQuad(nums)) return null;
    const [a, b, c, d] = nums;
    right.pop();
    right.push(((a << 8) | b).toString(16));
    right.push(((c << 8) | d).toString(16));
  }

  const missing = 8 - left.length - right.length;
  if (missing < 0) return null;
  if (missing > 0 && parts.length !== 2) return null;
  if (missing === 0 && parts.length === 2) return null;

  const hextets = [...left, ...Array<string>(missing).fill('0'), ...right];
  if (hextets.length !== 8) return null;

  let result = 0n;
  for (const h of hextets) {
    if (!/^[0-9a-f]{1,4}$/.test(h)) return null;
    result = (result << 16n) | BigInt(parseInt(h, 16));
  }
  return result;
}

function ipv6InNetwork(addr: bigint, network: bigint, prefixLen: number): boolean {
  if (prefixLen === 0) return true;
  const mask = ((1n << BigInt(prefixLen)) - 1n) << BigInt(128 - prefixLen);
  return (addr & mask) === (network & mask);
}

function collapseIpv4Mapped(ip: string): string | null {
  const n = ipv6ToBigInt(ip);
  if (n === null) return null;
  if (n >> 32n === 0xffffn) {
    const v4 = Number(n & 0xffffffffn);
    return `${(v4 >>> 24) & 0xff}.${(v4 >>> 16) & 0xff}.${(v4 >>> 8) & 0xff}.${v4 & 0xff}`;
  }
  return null;
}

const IPV6_BLOCKED_NETWORKS: ReadonlyArray<readonly [bigint, number]> = [
  [0x00000000000000000000000000000000n, 8],
  [0x01000000000000000000000000000000n, 8],
  [0x02000000000000000000000000000000n, 7],
  [0x04000000000000000000000000000000n, 6],
  [0x08000000000000000000000000000000n, 5],
  [0x10000000000000000000000000000000n, 4],
  [0x20010000000000000000000000000000n, 23],
  [0x20010db8000000000000000000000000n, 32],
  [0x20020000000000000000000000000000n, 16],
  [0x3fff0000000000000000000000000000n, 20],
  [0x40000000000000000000000000000000n, 3],
  [0x60000000000000000000000000000000n, 3],
  [0x80000000000000000000000000000000n, 3],
  [0xa0000000000000000000000000000000n, 3],
  [0xc0000000000000000000000000000000n, 3],
  [0xe0000000000000000000000000000000n, 4],
  [0xf0000000000000000000000000000000n, 5],
  [0xf8000000000000000000000000000000n, 6],
  [0xfc000000000000000000000000000000n, 7],
  [0xfe000000000000000000000000000000n, 9],
  [0xfe800000000000000000000000000000n, 10],
];

const IPV6_BLOCKED_EXCEPTIONS: ReadonlyArray<readonly [bigint, number]> = [
  [0x20010001000000000000000000000001n, 128],
  [0x20010001000000000000000000000002n, 128],
  [0x20010003000000000000000000000000n, 32],
  [0x20010004011200000000000000000000n, 48],
  [0x20010020000000000000000000000000n, 28],
  [0x20010030000000000000000000000000n, 28],
];

function ipv6IsBlockedForSsrf(ip: string): boolean {
  const addr = ipv6ToBigInt(ip);
  if (addr === null) return false;
  if (IPV6_BLOCKED_EXCEPTIONS.some(([net, plen]) => ipv6InNetwork(addr, net, plen))) {
    return false;
  }
  return IPV6_BLOCKED_NETWORKS.some(([net, plen]) => ipv6InNetwork(addr, net, plen));
}

export function firstBlockedAddress(resolved: ReadonlyArray<{ address: string }>): string | null {
  for (const entry of resolved) {
    const ipStr = entry.address;
    const family = isIP(ipStr);
    if (family === 0) continue;
    if (family === 4) {
      if (ipv4IsBlockedForSsrf(ipStr)) return ipStr;
    } else {
      const collapsed = collapseIpv4Mapped(ipStr);
      if (collapsed !== null) {
        if (ipv4IsBlockedForSsrf(collapsed)) return ipStr;
      } else if (ipv6IsBlockedForSsrf(ipStr)) {
        return ipStr;
      }
    }
  }
  return null;
}
