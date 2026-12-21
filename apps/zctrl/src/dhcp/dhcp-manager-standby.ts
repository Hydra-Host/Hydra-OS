import { getErrorMessage } from '../common/error-utils.js';

import type { DhcpLogger, DhcpStandbyHealth } from './dhcp-manager-types.js';

export interface DhcpStandbyTrackerDeps {
  readonly logger: DhcpLogger;
  readonly leaderTtlSeconds: number;
  nowMs(): number;
}

export type DhcpStandbyCounters = Pick<
  DhcpStandbyHealth,
  'claimFailureCount' | 'lastClaimError' | 'hydrateStalledSince'
>;

// Leadership-claim failures and hydrate-stall timing reported through the standby health.
export class DhcpStandbyTracker {
  private claimFailureCount = 0;
  private lastClaimError: string | null = null;
  private hydrateStalledSinceMs: number | null = null;
  private hydrateStallWarned = false;

  constructor(private readonly deps: DhcpStandbyTrackerDeps) {}

  noteClaimFailure(error: unknown, jobId: string): void {
    this.claimFailureCount += 1;
    this.lastClaimError = getErrorMessage(error);
    this.deps.logger.warn(`DHCP opportunistic leadership claim failed: ${this.lastClaimError}`, { jobId });
  }

  noteLeader(): void {
    this.lastClaimError = null;
  }

  noteHydrateStall(jobId: string): void {
    if (this.hydrateStalledSinceMs === null) {
      this.hydrateStalledSinceMs = this.deps.nowMs();
    }
    const stalledForMs = this.deps.nowMs() - this.hydrateStalledSinceMs;
    if (stalledForMs > this.deps.leaderTtlSeconds * 1000 && !this.hydrateStallWarned) {
      this.hydrateStallWarned = true;
      this.deps.logger.warn('DHCP leader holds the lock but cannot hydrate; failover is blocked', { jobId });
    }
  }

  clearHydrateStall(): void {
    this.hydrateStalledSinceMs = null;
    this.hydrateStallWarned = false;
  }

  counters(): DhcpStandbyCounters {
    return {
      claimFailureCount: this.claimFailureCount,
      lastClaimError: this.lastClaimError,
      hydrateStalledSince: this.hydrateStalledSinceMs,
    };
  }
}
