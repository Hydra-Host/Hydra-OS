import { z } from 'zod';

import { pxeTransfer } from '../common/redis/redis-keys.js';
import type { RedisLeaseCache } from '../dhcp/lease-store/redis-lease-store.js';
import { deviceLookup, dhcpLease, leaseRecordSchema, normalizeMacForLookup } from '../wire/index.js';

import type { TftpSessionOutcome } from './tftp-server.js';

// ~45 full 1468-byte blocks: below this a resend ratio is noise, and a tsize probe must not clear the flag
const MIN_SAMPLE_BYTES = 64 * 1024;
const DEGRADED_RESEND_RATIO = 0.05;
export const PXE_TRANSFER_TTL_SECONDS = 7 * 24 * 60 * 60;

export const pxeTransferMarkerSchema = z.object({
  degraded: z.boolean(),
  resentPct: z.number(),
  gaveUp: z.boolean(),
  mac: z.string(),
  at: z.number(),
});

export type PxeTransferMarker = z.infer<typeof pxeTransferMarkerSchema>;

/** true = lossy link, false = clean transfer, null = too small to judge */
export function classifyTftpTransfer(outcome: TftpSessionOutcome): boolean | null {
  if (outcome.gaveUp) return true;
  if (outcome.bytes < MIN_SAMPLE_BYTES) return null;
  return outcome.resentBytes / outcome.bytes >= DEGRADED_RESEND_RATIO;
}

/** resolves the client through its DHCP lease and device pointer; unknown clients are skipped */
export async function recordTftpTransfer(
  cache: RedisLeaseCache,
  clientIp: string,
  outcome: TftpSessionOutcome,
): Promise<PxeTransferMarker | null> {
  const degraded = classifyTftpTransfer(outcome);
  if (degraded === null) return null;
  const rawLease = await cache.get(dhcpLease(clientIp));
  if (rawLease === null) return null;
  const lease = leaseRecordSchema.safeParse(JSON.parse(rawLease));
  if (!lease.success) return null;
  const deviceId = (await cache.get(deviceLookup('mac', normalizeMacForLookup(lease.data.mac))))?.trim();
  if (!deviceId) return null;
  const marker: PxeTransferMarker = {
    degraded,
    resentPct: outcome.bytes > 0 ? Math.round((outcome.resentBytes / outcome.bytes) * 1000) / 10 : 0,
    gaveUp: outcome.gaveUp,
    mac: lease.data.mac,
    at: Date.now(),
  };
  await cache.set(pxeTransfer(deviceId), JSON.stringify(marker), PXE_TRANSFER_TTL_SECONDS);
  return marker;
}
