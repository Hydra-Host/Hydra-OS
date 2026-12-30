import { z } from 'zod';

import { ZCTRL_TIMESTAMP_UNIT } from './job-result.js';

export const AGENT_SESSION_KINDS = ['open', 'close', 'rejected'] as const;

export const agentSessionResultSchema = z.object({
  device_id: z.string(),
  zone_prefix: z.string(),
  zctrl_instance_id: z.string(),
  kind: z.enum(AGENT_SESSION_KINDS),
  peer_ip: z.string().nullable(),
  boot_id: z.string().nullable(),
  plan_id: z.string().nullable(),
  reason: z.string().nullable(),
  timestamp: z.number().describe(ZCTRL_TIMESTAMP_UNIT),
});

export type AgentSessionResult = z.infer<typeof agentSessionResultSchema>;

// the key on a failed step's result that carries what the zone controller saw when the live agent went missing
export const LIVE_AGENT_SIGNALS_KEY = 'live_agent_signals';

export const liveAgentSignalsSchema = z.object({
  trigger: z.enum(['never_connected', 'lost']),
  since_ms: z.number(),
  live_ip: z.string().nullable(),
  // null: no address to probe or the probe could not run
  reachable: z.boolean().nullable(),
  // null: the session record could not be read
  session_attempts: z.number().int().nonnegative().nullable(),
  rejected_attempts: z.number().int().nonnegative().nullable(),
  bmc_power: z.enum(['on', 'off', 'unknown']),
  // the device booted the boot script again after since_ms; null when the boot record could not be read
  rebooted: z.boolean().nullable(),
});

export type LiveAgentSignals = z.infer<typeof liveAgentSignalsSchema>;
