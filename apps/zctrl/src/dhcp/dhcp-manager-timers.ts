import { HYDRATE_RETRY_MS } from './dhcp-manager-helpers.js';
import type { DhcpRuntimeConfig, DhcpRuntimeConfigChange } from './dhcp.config.js';

type Timer = ReturnType<typeof setInterval>;

// The manager's reconcile-poll, lease-prune and hydrate-retry timers, all unref'd.
export class DhcpManagerTimers {
  private pollTimer: Timer | null = null;
  private pruneTimer: Timer | null = null;
  private hydrateRetryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly reconcile: (jobId: string) => void,
    private readonly prune: (jobId: string) => void,
  ) {}

  arm(config: DhcpRuntimeConfig, jobId: string): void {
    this.pollTimer = every(() => this.reconcile(jobId), config.leaderPollMs);
    this.pruneTimer = every(() => this.prune(jobId), config.pruneIntervalMs);
  }

  // Only re-arms timers arm() started: start's first reconcile reads the tuning before they exist.
  rearm(change: DhcpRuntimeConfigChange, jobId: string): void {
    if (change.pollChanged && this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = every(() => this.reconcile(jobId), change.config.leaderPollMs);
    }
    if (change.pruneChanged && this.pruneTimer !== null) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = every(() => this.prune(jobId), change.config.pruneIntervalMs);
    }
  }

  scheduleHydrateRetry(jobId: string): void {
    if (this.hydrateRetryTimer !== null) return;
    this.hydrateRetryTimer = setTimeout(() => {
      this.hydrateRetryTimer = null;
      this.reconcile(jobId);
    }, HYDRATE_RETRY_MS);
    this.hydrateRetryTimer.unref?.();
  }

  clearAll(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.pruneTimer !== null) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
    if (this.hydrateRetryTimer !== null) {
      clearTimeout(this.hydrateRetryTimer);
      this.hydrateRetryTimer = null;
    }
  }
}

function every(task: () => void, ms: number): Timer {
  const timer = setInterval(task, ms);
  timer.unref?.();
  return timer;
}
