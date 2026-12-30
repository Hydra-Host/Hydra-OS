import { ipv4ToInt } from '@repo/utils';

export function isRefusedScrapeTargetIpv4(ip: string): boolean {
  const value = ipv4ToInt(ip);
  if (value === null) return true;
  const first = value >>> 24;
  if (first === 0 || first === 127) return true;
  if (value >>> 16 === 0xa9fe) return true;
  return first >= 224;
}
