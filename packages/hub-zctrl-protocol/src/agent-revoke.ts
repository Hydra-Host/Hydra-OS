import { z } from 'zod';

export const AGENT_REVOKE_REASONS = ['deprovision_completed', 'deprovision_failed', 'decommissioned', 'staff'] as const;

const reasonSchema = z.enum(AGENT_REVOKE_REASONS).describe('Why the hub revokes the device agent tokens.');

export const agentRevokePayloadSchema = z.discriminatedUnion('scope', [
  z
    .object({
      scope: z.literal('device').describe('Revoke the agent tokens of one device.'),
      device_id: z.string().uuid().describe('Device whose agent tokens are revoked.'),
      reason: reasonSchema,
    })
    .strict(),
  z
    .object({
      scope: z.literal('zone').describe('Revoke the agent tokens of every device of the zone.'),
      reason: reasonSchema,
    })
    .strict(),
]);

export type AgentRevokePayload = z.infer<typeof agentRevokePayloadSchema>;
