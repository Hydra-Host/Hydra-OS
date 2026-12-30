import type { LiveAgentSignals } from '@repo/hub-zctrl-protocol';

export type LiveAgentSeverity = 'security' | 'ops' | 'none';

export interface LiveAgentGrade {
  severity: LiveAgentSeverity;
  reason: string;
}

// The failure is the same whatever the cause; only who is told and how loudly follows from the signals.
// A live OS that answers on the network, is powered on, and never even tried to reach the zone controller is
// running something other than the image the zone controller served.
export function gradeLiveAgentFailure(signals: LiveAgentSignals): LiveAgentGrade {
  if (signals.bmc_power === 'off') {
    return { severity: 'none', reason: 'the BMC reports the device powered off' };
  }
  if (signals.rebooted) {
    return { severity: 'none', reason: 'the device booted again after its agent went missing' };
  }
  if (signals.reachable === false) {
    return { severity: 'ops', reason: `the live OS at ${signals.live_ip ?? 'its address'} does not answer ping` };
  }
  if (signals.rejected_attempts !== null && signals.rejected_attempts > 0) {
    return {
      severity: 'ops',
      reason: `the zone controller refused ${signals.rejected_attempts} of ${signals.session_attempts ?? 'its'} agent session attempts`,
    };
  }
  if (signals.session_attempts !== null && signals.session_attempts > 0) {
    return { severity: 'ops', reason: `the agent tried ${signals.session_attempts} times but no session stayed open` };
  }
  // security needs every signal read: an unread session or boot record could hide an attempt or a power cycle
  if (
    signals.reachable === true &&
    signals.bmc_power === 'on' &&
    signals.session_attempts === 0 &&
    signals.rebooted === false
  ) {
    return {
      severity: 'security',
      reason: `the live OS at ${signals.live_ip ?? 'its address'} answers ping and is powered on, but its agent never tried to connect`,
    };
  }
  return {
    severity: 'ops',
    reason: 'a probe of the live OS, its BMC or its session record failed, so tampering cannot be told apart',
  };
}

export const LIVE_AGENT_DEVICE_REPEAT_WINDOW_MS = 24 * 60 * 60 * 1000;
export const LIVE_AGENT_ZONE_WINDOW_MS = 60 * 60 * 1000;
// distinct devices of one zone, this one included, that make a zone-wide pattern
export const LIVE_AGENT_ZONE_DEVICES = 3;

export interface LiveAgentHistory {
  // earlier graded alerts (severity other than none) on this device inside the repeat window
  devicePriorAlerts: number;
  // distinct devices of the zone, this one included, with a graded alert inside the zone window
  zoneDevices: number;
}

export function isEscalated(severity: LiveAgentSeverity, history: LiveAgentHistory): boolean {
  if (severity === 'none') return false;
  return history.devicePriorAlerts > 0 || history.zoneDevices >= LIVE_AGENT_ZONE_DEVICES;
}
