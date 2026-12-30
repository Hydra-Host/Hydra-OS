// The severity table for a live OS whose agent went missing: one failure, graded only by the failure-time signals.
import type { LiveAgentSignals } from '@repo/hub-zctrl-protocol';
import { describe, expect, it } from 'vitest';
import { gradeLiveAgentFailure, isEscalated, LIVE_AGENT_ZONE_DEVICES } from '../live-agent-severity';

function signals(overrides: Partial<LiveAgentSignals> = {}): LiveAgentSignals {
  return {
    trigger: 'never_connected',
    since_ms: 1_000,
    live_ip: '10.9.0.7',
    reachable: true,
    session_attempts: 0,
    rejected_attempts: 0,
    bmc_power: 'on',
    rebooted: false,
    ...overrides,
  };
}

describe('gradeLiveAgentFailure', () => {
  it.each([
    ['reachable, powered on, no agent attempt: something else runs on the box', signals(), 'security'],
    ['the same after the agent was lost mid-plan', signals({ trigger: 'lost' }), 'security'],
    ['refused handshakes', signals({ session_attempts: 1, rejected_attempts: 1 }), 'ops'],
    ['repeated attempts with none refused', signals({ session_attempts: 3 }), 'ops'],
    ['the live OS stopped answering', signals({ reachable: false }), 'ops'],
    ['no address to probe', signals({ live_ip: null, reachable: null }), 'ops'],
    ['the BMC could not be read', signals({ bmc_power: 'unknown' }), 'ops'],
    ['the session record could not be read', signals({ session_attempts: null, rejected_attempts: null }), 'ops'],
    ['the boot record could not be read', signals({ rebooted: null }), 'ops'],
    ['the BMC reports power off', signals({ bmc_power: 'off' }), 'none'],
    ['powered off even though unreachable', signals({ bmc_power: 'off', reachable: false }), 'none'],
    ['a reboot after the agent went missing', signals({ rebooted: true }), 'none'],
  ] as const)('%s → %s', (_label, input, severity) => {
    expect(gradeLiveAgentFailure(input).severity).toBe(severity);
  });

  it('never raises a security alert while any agent attempt reached the zone controller', () => {
    for (const attempts of [1, 2, 10]) {
      expect(gradeLiveAgentFailure(signals({ session_attempts: attempts })).severity).not.toBe('security');
    }
  });

  it('names the refused attempts in the reason', () => {
    expect(gradeLiveAgentFailure(signals({ session_attempts: 4, rejected_attempts: 3 })).reason).toBe(
      'the zone controller refused 3 of 4 agent session attempts',
    );
  });
});

describe('isEscalated', () => {
  it('escalates a repeat on the same device', () => {
    expect(isEscalated('ops', { devicePriorAlerts: 1, zoneDevices: 1 })).toBe(true);
  });

  it('escalates when enough devices of the zone fail the same way', () => {
    expect(isEscalated('security', { devicePriorAlerts: 0, zoneDevices: LIVE_AGENT_ZONE_DEVICES })).toBe(true);
    expect(isEscalated('security', { devicePriorAlerts: 0, zoneDevices: LIVE_AGENT_ZONE_DEVICES - 1 })).toBe(false);
  });

  it('never escalates a failure that raises no alert', () => {
    expect(isEscalated('none', { devicePriorAlerts: 5, zoneDevices: 10 })).toBe(false);
  });
});
