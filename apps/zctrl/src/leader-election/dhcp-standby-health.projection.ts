import type { z } from 'zod';

import type { DhcpStandbyHealth } from '../dhcp/dhcp-manager.service';

import type { dhcpStandbyHealthSchema } from '../zctrl-status/zctrl-status.schema';

export type DhcpStandbyHealthPayload = z.infer<typeof dhcpStandbyHealthSchema>;

// /api/status and the presence hash are unauthenticated: a raw Redis or transport error (may embed hostnames/ports) must not leak.
const STATUS_ERROR_MAX_LEN = 120;

export function sanitizeStatusError(raw: string | null): string | null {
  if (raw === null) return null;
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  return collapsed.length > STATUS_ERROR_MAX_LEN ? `${collapsed.slice(0, STATUS_ERROR_MAX_LEN)}…` : collapsed;
}

export function projectDhcpStandbyHealth(standby: DhcpStandbyHealth): DhcpStandbyHealthPayload {
  return {
    is_leader: standby.isLeader,
    hydrated: standby.hydrated,
    answering: standby.answering,
    pxe_port_bound: standby.pxePortBound,
    claim_failure_count: standby.claimFailureCount,
    last_claim_error: sanitizeStatusError(standby.lastClaimError),
    hydrate_stalled_since: standby.hydrateStalledSince,
  };
}
