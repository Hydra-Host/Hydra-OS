import { z } from 'zod';

import { ipv4ToInt, isIpv4, isIpv6 } from '@repo/utils';

function ipFamily(value: string): 0 | 4 | 6 {
  if (isIpv4(value)) return 4;
  return isIpv6(value) ? 6 : 0;
}

function isValidIpv4Netmask(s: string): boolean {
  const val = ipv4ToInt(s);
  if (val === null) return false;
  let foundZero = false;
  for (let i = 31; i >= 0; i--) {
    const bit = Math.floor(val / 2 ** i) & 1;
    if (bit === 0) foundZero = true;
    else if (foundZero) return false;
  }
  return true;
}

function isValidIpv4Hostmask(s: string): boolean {
  const val = ipv4ToInt(s);
  if (val === null) return false;
  let foundZero = false;
  for (let i = 0; i < 32; i++) {
    const bit = Math.floor(val / 2 ** i) & 1;
    if (bit === 0) foundZero = true;
    else if (foundZero) return false;
  }
  return true;
}

export function isCidr(value: string): boolean {
  const slashIdx = value.indexOf('/');
  if (slashIdx === -1) {
    return ipFamily(value) !== 0;
  }
  const host = value.slice(0, slashIdx);
  const prefix = value.slice(slashIdx + 1);
  const family = ipFamily(host);
  if (family === 0) return false;
  if (/^\d+$/.test(prefix)) {
    const bits = Number(prefix);
    const max = family === 4 ? 32 : 128;
    return bits >= 0 && bits <= max;
  }
  if (family === 4) {
    return isValidIpv4Netmask(prefix) || isValidIpv4Hostmask(prefix);
  }
  return false;
}

export const networkScanSagaPayloadSchema = z
  .object({
    subnet: z.string().refine(isCidr, { message: 'Invalid CIDR notation' }),
  })
  .strict();

export type NetworkScanSagaPayload = z.infer<typeof networkScanSagaPayloadSchema>;
