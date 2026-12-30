// The failure-time signals the hub grades a missing live agent by: probes are faked, and a probe that throws or
// hangs must degrade to "unknown" instead of holding up the failure.
import { describe, expect, it, vi } from 'vitest';

import type { AgentSessionSummary } from '../../agent/session-record/agent-session-record';
import { LiveAgentSignalCollector, type LiveAgentSignalProbes } from '../live-agent-signals';

const SINCE_MS = 1_000_000;

function sessions(attempts: AgentSessionSummary['attempts']): AgentSessionSummary {
  return { lost: false, lostAtMs: null, peerIp: null, attempts };
}

function probes(overrides: Partial<LiveAgentSignalProbes> = {}): LiveAgentSignalProbes {
  return {
    ping: async () => true,
    powerState: async () => 'on',
    sessions: async () => sessions([]),
    latestBootAtMs: async () => SINCE_MS - 60_000,
    ...overrides,
  };
}

const request = {
  jobId: 'plan-1',
  deviceId: 'dev-1',
  trigger: 'never_connected' as const,
  sinceMs: SINCE_MS,
  liveIp: '10.9.0.7',
  payload: { bmc_ip: '10.3.0.7' },
};

describe('LiveAgentSignalCollector', () => {
  it('reports a reachable, powered-on live OS that never tried to open a session', async () => {
    await expect(new LiveAgentSignalCollector(probes()).collect(request)).resolves.toEqual({
      trigger: 'never_connected',
      since_ms: SINCE_MS,
      live_ip: '10.9.0.7',
      reachable: true,
      session_attempts: 0,
      rejected_attempts: 0,
      bmc_power: 'on',
      rebooted: false,
    });
  });

  it('counts only the session attempts after the live OS went silent', async () => {
    const collector = new LiveAgentSignalCollector(
      probes({
        sessions: async () =>
          sessions([
            { atMs: SINCE_MS - 1, outcome: 'accepted' },
            { atMs: SINCE_MS + 1, outcome: 'rejected', reason: 'peer_mismatch' },
            { atMs: SINCE_MS + 2, outcome: 'rejected', reason: 'peer_mismatch' },
          ]),
      }),
    );

    await expect(collector.collect(request)).resolves.toMatchObject({ session_attempts: 2, rejected_attempts: 2 });
  });

  it('flags a boot script fetch after the silence began as a reboot', async () => {
    const collector = new LiveAgentSignalCollector(probes({ latestBootAtMs: async () => SINCE_MS + 30_000 }));

    await expect(collector.collect(request)).resolves.toMatchObject({ rebooted: true });
  });

  it('does not probe reachability without a live address', async () => {
    const ping = vi.fn(async () => true);

    const signals = await new LiveAgentSignalCollector(probes({ ping })).collect({ ...request, liveIp: null });

    expect(signals.reachable).toBeNull();
    expect(ping).not.toHaveBeenCalled();
  });

  it('degrades failed probes to unknown instead of failing the collection', async () => {
    const collector = new LiveAgentSignalCollector(
      probes({
        ping: async () => {
          throw new Error('ping failed');
        },
        powerState: async () => {
          throw new Error('no BMC credentials');
        },
        sessions: async () => {
          throw new Error('redis down');
        },
        latestBootAtMs: async () => {
          throw new Error('redis down');
        },
      }),
    );

    await expect(collector.collect(request)).resolves.toMatchObject({
      reachable: null,
      bmc_power: 'unknown',
      session_attempts: null,
      rejected_attempts: null,
      rebooted: null,
    });
  });

  it('tells a device with no boot on record apart from a boot record that could not be read', async () => {
    const collector = new LiveAgentSignalCollector(probes({ latestBootAtMs: async () => null }));

    await expect(collector.collect(request)).resolves.toMatchObject({ rebooted: false });
  });

  it('stops waiting on a BMC that does not answer', async () => {
    vi.useFakeTimers();
    try {
      const collector = new LiveAgentSignalCollector(probes({ powerState: () => new Promise(() => {}) }), 5_000);

      const collected = collector.collect(request);
      await vi.advanceTimersByTimeAsync(5_000);

      await expect(collected).resolves.toMatchObject({ bmc_power: 'unknown', reachable: true });
    } finally {
      vi.useRealTimers();
    }
  });
});
