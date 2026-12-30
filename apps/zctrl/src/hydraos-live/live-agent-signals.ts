import type { LiveAgentSignals } from '@repo/hub-zctrl-protocol';

import type { AgentSessionSummary } from '../agent/session-record/agent-session-record';
import { withTimeout } from '../common/async/with-timeout';

export interface LiveAgentSignalRequest {
  jobId: string;
  deviceId: string;
  trigger: LiveAgentSignals['trigger'];
  // when the live OS was last seen without an agent, or when its agent session closed
  sinceMs: number;
  liveIp: string | null;
  // the saga payload, which carries the sealed BMC credentials
  payload: unknown;
}

export interface LiveAgentSignalProbes {
  ping(jobId: string, ip: string): Promise<boolean | null>;
  powerState(jobId: string, payload: unknown): Promise<LiveAgentSignals['bmc_power']>;
  sessions(deviceId: string): Promise<AgentSessionSummary>;
  latestBootAtMs(deviceId: string): Promise<number | null>;
}

export interface LiveAgentSignalCollectorLike {
  collect(request: LiveAgentSignalRequest): Promise<LiveAgentSignals>;
}

// a BMC can take 40s and more to answer; the failure must not wait on it
export const LIVE_AGENT_SIGNAL_TIMEOUT_MS = 20_000;

async function settle<T>(probe: () => Promise<T>, fallback: T, timeoutMs: number): Promise<T> {
  const settled = await withTimeout(
    probe().then(
      (value) => ({ value }),
      () => null,
    ),
    timeoutMs,
  );
  return settled === null ? fallback : settled.value;
}

// read-only probes: nothing here may power off or reboot the device
export class LiveAgentSignalCollector implements LiveAgentSignalCollectorLike {
  constructor(
    private readonly probes: LiveAgentSignalProbes,
    private readonly timeoutMs: number = LIVE_AGENT_SIGNAL_TIMEOUT_MS,
  ) {}

  async collect(request: LiveAgentSignalRequest): Promise<LiveAgentSignals> {
    const { jobId, deviceId, liveIp, sinceMs } = request;
    const [reachable, bmcPower, sessions, bootAtMs] = await Promise.all([
      liveIp === null ? Promise.resolve(null) : settle(() => this.probes.ping(jobId, liveIp), null, this.timeoutMs),
      settle(() => this.probes.powerState(jobId, request.payload), 'unknown' as const, this.timeoutMs),
      settle<AgentSessionSummary | null>(() => this.probes.sessions(deviceId), null, this.timeoutMs),
      settle<number | null | undefined>(() => this.probes.latestBootAtMs(deviceId), undefined, this.timeoutMs),
    ]);
    const attempts = sessions === null ? null : sessions.attempts.filter((attempt) => attempt.atMs > sinceMs);
    return {
      trigger: request.trigger,
      since_ms: sinceMs,
      live_ip: liveIp,
      reachable,
      session_attempts: attempts === null ? null : attempts.length,
      rejected_attempts: attempts === null ? null : attempts.filter((attempt) => attempt.outcome === 'rejected').length,
      bmc_power: bmcPower,
      rebooted: bootAtMs === undefined ? null : bootAtMs !== null && bootAtMs > sinceMs,
    };
  }
}

let collector: LiveAgentSignalCollectorLike | null = null;

// cross-module seam like getPlanReader: the oob module owns the BMC probe, the processor and the live waits read it
export function getLiveAgentSignalCollector(): LiveAgentSignalCollectorLike | null {
  return collector;
}

export function setLiveAgentSignalCollector(next: LiveAgentSignalCollectorLike | null): void {
  collector = next;
}
