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

export function ipv4IsBlockedForSsrf(ip: string): boolean {
  if (IPV4_BLOCKED_EXCEPTIONS.has(ip)) return false;
  if (inIpv4Range(ip, '127.0.0.0', '127.255.255.255')) return true;
  if (inIpv4Range(ip, '10.0.0.0', '10.255.255.255')) return true;
  if (inIpv4Range(ip, '172.16.0.0', '172.31.255.255')) return true;
  if (inIpv4Range(ip, '192.168.0.0', '192.168.255.255')) return true;
  if (inIpv4Range(ip, '100.64.0.0', '100.127.255.255')) return true;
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
