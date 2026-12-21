import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { logError, logInfo, logWarning } from '../logger/logger.service.js';
import type { NetworkInterface } from '../zctrl-network/self-network.js';

import type { DhcpAtomValue } from './dhcp-atom-value.schema.js';
import type { DhcpLogger } from './dhcp-manager-types.js';

export const WILDCARD_ADDRESS = '0.0.0.0';
export const ZERO_IP = '0.0.0.0';
export const HYDRATE_RETRY_MS = 250;
// Dual-delivery (AF_PACKET + dgram) lands within microseconds; 500ms is huge margin yet far
// under RFC 2131's ~3-5s first client retransmit.
export const DUP_WINDOW_MS = 500;
// Soft cap: prune expired entries on insert once exceeded. Unexpired entries are never evicted
// (that would break dedup) — the map self-bounds at the request rate over one DUP_WINDOW_MS.
export const DEDUP_MAP_CAP = 256;
export const DEFAULT_LEADER_TTL_SECONDS = 30;

// Covers atoms AND current interface IPs so reconcile rebuilds on either an atom edit or a
// live NIC change; sorted inputs keep the digest deterministic.
export function atomConfigFingerprint(
  atoms: ReadonlyMap<string, DhcpAtomValue>,
  interfaces: readonly NetworkInterface[],
): string {
  const atomEntries = [...atoms.entries()].sort(([a], [b]) => a.localeCompare(b));
  // Only name+ip — the fields that affect atom-to-interface mapping.
  const ifaceEntries = [...interfaces]
    .map((i): readonly [string, string] => [i.name, i.ip])
    .sort(([a], [b]) => a.localeCompare(b));
  return createHash('sha256')
    .update(JSON.stringify([atomEntries, ifaceEntries]))
    .digest('hex');
}

// Null off Linux or on any read error, which skips the stale-ifindex comparison.
export function readSysIfindex(ifname: string): number | null {
  if (process.platform !== 'linux') return null;
  try {
    const ifindex = parseInt(readFileSync(`/sys/class/net/${ifname}/ifindex`, 'utf8').trim(), 10);
    return Number.isInteger(ifindex) ? ifindex : null;
  } catch {
    return null;
  }
}

export function defaultLogger(): DhcpLogger {
  return {
    info: (message, context) => void logInfo(message, context),
    warn: (message, context) => void logWarning(message, context),
    error: (message, context) => void logError(message, context),
  };
}
