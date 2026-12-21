import { initContract } from '@ts-rest/core';
import { z } from 'zod';
import { RevokeAgentTokenResponseSchema } from '../schemas/device-agent';
import { ErrorResponseSchema } from '../schemas/responses';
import { type RouteMetadata } from './metadata';
import { authedRoleGatedErrorResponses } from './responses';

const c = initContract();

export const deviceAgentRoutes = c.router({
  revokeDeviceAgentToken: {
    method: 'POST',
    path: '/servers/:deviceId/agent-token/revoke',
    pathParams: z.object({ deviceId: z.string().uuid().describe('Device whose agent token to revoke') }),
    body: z.object({}),
    responses: {
      ...authedRoleGatedErrorResponses,
      202: RevokeAgentTokenResponseSchema,
      400: ErrorResponseSchema,
      404: ErrorResponseSchema,
      409: ErrorResponseSchema,
    },
    summary: 'Revoke the agent token of a device',
    description:
      'Enqueues the zone controller agent_revoke saga for the device. The zone controller deletes the device agent tokens and ends the open agent sessions. The answer means enqueued, not done. Requires device-agent:revoke. Refused with 409 when the zone is not enrolled for sealed transport, and nothing is enqueued.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },
  revokeZoneAgentTokens: {
    method: 'POST',
    path: '/zones/:zoneId/agent-tokens/revoke',
    pathParams: z.object({ zoneId: z.string().uuid().describe('Zone whose agent tokens to revoke') }),
    body: z.object({}),
    responses: {
      ...authedRoleGatedErrorResponses,
      202: RevokeAgentTokenResponseSchema,
      404: ErrorResponseSchema,
      409: ErrorResponseSchema,
    },
    summary: 'Revoke every device agent token of a zone',
    description:
      'Enqueues the zone controller agent_revoke saga with the zone scope. The zone controller deletes every device and discovery agent token of the zone and ends the open agent sessions. The answer means enqueued, not done. Requires device-agent:revoke. Refused with 409 when the zone is not enrolled for sealed transport, and nothing is enqueued.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },
});
