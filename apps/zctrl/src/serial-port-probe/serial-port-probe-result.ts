import { isRecord } from '@repo/utils';

export interface SerialPortProbeResult {
  port: string | null;
  baud: unknown;
  source: string;
  confirmed: boolean;
  notes: string[];
  candidates: string[];
  error?: string;
  matched_at_seconds?: number | null;
  agent_writes?: unknown;
  probe_duration_seconds?: number | null;
  write_error?: string;
  probe_error?: string;
}

export function emptyResult(error: string, options?: { candidates?: string[] | null }): SerialPortProbeResult {
  return {
    port: null,
    baud: null,
    source: 'none',
    confirmed: false,
    notes: [],
    candidates: options?.candidates ?? [],
    error,
  };
}

export function activeCandidates(detectedPorts: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const [name, info] of Object.entries(detectedPorts)) {
    if (isRecord(info) && info['hardware_status'] === 'active' && info['physically_accessible'] !== false) {
      out.push(name);
    }
  }
  return out;
}
