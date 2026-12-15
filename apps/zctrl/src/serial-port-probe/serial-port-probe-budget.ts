export const AGENT_COLLECT_TIMEOUT_S = 20.0;
export const PROBE_SOL_WARMUP_S = 2.0;
export const AGENT_SETTLE_MS = 1500;
export const PER_PORT_WRITE_BUDGET_S = 12.0;
export const WRITE_BASE_OVERHEAD_S = 5.0 + AGENT_SETTLE_MS / 1000.0;
export const SOL_GRACE_S = 5.0;
export const OVERALL_GRACE_S = 10.0;

export function writeTimeout(numCandidates: number): number {
  return WRITE_BASE_OVERHEAD_S + PER_PORT_WRITE_BUDGET_S * Math.max(numCandidates, 1);
}

export function solProbeTimeout(writeTimeoutS: number): number {
  return PROBE_SOL_WARMUP_S + writeTimeoutS + SOL_GRACE_S;
}

export function overallGuard(solProbeTimeoutS: number): number {
  return AGENT_COLLECT_TIMEOUT_S + solProbeTimeoutS + OVERALL_GRACE_S;
}
