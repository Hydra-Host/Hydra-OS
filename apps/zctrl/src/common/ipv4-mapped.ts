import { isIPv4 } from 'node:net';

const V4_MAPPED_PREFIX = '::ffff:';

export function stripV4MappedPrefix(ip: string): string {
  if (!ip.toLowerCase().startsWith(V4_MAPPED_PREFIX)) return ip;
  const inner = ip.slice(V4_MAPPED_PREFIX.length);
  return isIPv4(inner) ? inner : ip;
}
