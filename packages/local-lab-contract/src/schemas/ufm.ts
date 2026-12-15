import { z } from 'zod';

export const UfmFaultScopeSchema = z
  .enum(['reads', 'writes', 'all'])
  .describe('Which UFM REST requests a fault hits: GETs, every other verb, or both');
export type UfmFaultScope = z.infer<typeof UfmFaultScopeSchema>;

export const UfmCreateConflictSchema = z
  .enum(['conflict', 'upsert'])
  .describe('How a create of an existing P_Key answers: 400 as UFM 6.25.1-7 does, or a 200 that merges the members');
export type UfmCreateConflict = z.infer<typeof UfmCreateConflictSchema>;

export const UfmMemberSchema = z.object({
  guid: z.string().describe('Port GUID, 16 lowercase hex digits'),
  membership: z.enum(['full', 'limited']).describe('Partition membership of the port'),
  index0: z.boolean().describe('The P_Key sits at index 0 of the port P_Key table'),
});
export type UfmMember = z.infer<typeof UfmMemberSchema>;

export const UfmPartitionSchema = z.object({
  pkey: z.string().describe('Partition key as UFM lists it, unpadded lowercase hex such as 0x1000'),
  members: z.array(UfmMemberSchema).describe('Ports in the partition'),
});
export type UfmPartition = z.infer<typeof UfmPartitionSchema>;

export const UfmFaultSchema = z.object({
  id: z.number().int().describe('Fault id, in the order the faults were added'),
  scope: UfmFaultScopeSchema,
  status: z.number().int().nullable().describe('HTTP status answered instead of the real reply, or null for none'),
  latencyMs: z.number().int().nullable().describe('Delay added before the reply, or null for none'),
  remaining: z
    .number()
    .int()
    .nullable()
    .describe('Requests left before the fault clears itself; null while it lasts until cleared'),
});
export type UfmFault = z.infer<typeof UfmFaultSchema>;

export const UfmRequestSchema = z.object({
  at: z.string().describe('ISO time the sim UFM received the request'),
  method: z.string().describe('HTTP method'),
  path: z.string().describe('Request path, without the query'),
  status: z.number().int().describe('HTTP status the sim UFM answered'),
  durationMs: z.number().int().describe('Time to answer, injected latency included'),
  faultId: z.number().int().nullable().describe('Fault that shaped the answer, or null'),
});
export type UfmRequest = z.infer<typeof UfmRequestSchema>;

export const UfmSimStateSchema = z.object({
  version: z.string().describe('UFM release the sim reports'),
  createConflict: UfmCreateConflictSchema,
  partitions: z.array(UfmPartitionSchema).describe('Every partition the sim holds, the management one excluded'),
  faults: z.array(UfmFaultSchema).describe('Active faults, applied first-match in id order'),
  requests: z.array(UfmRequestSchema).describe('Most recent UFM REST requests first, at most 200'),
});
export type UfmSimState = z.infer<typeof UfmSimStateSchema>;

export const UFM_PLUGIN_ABSENT =
  'the simulated UFM needs the ufm plugin (packages/plugins/ufm), which this tree does not have';

export const UfmSimViewSchema = z.object({
  available: z
    .boolean()
    .describe(
      'The tree has the ufm plugin the simulated UFM serves from; false where it is absent, and then ufmSim.enable is read-only',
    ),
  enabled: z.boolean().describe('The stack runs the simulated UFM (ufmSim.enable)'),
  url: z.string().nullable().describe('https URL the bridges reach the sim UFM at, or null when it is off'),
  state: UfmSimStateSchema.nullable().describe('What the sim UFM holds, or null when it is off or unreadable'),
  readError: z.string().nullable().describe('Null when the read succeeded, otherwise why it did not'),
});
export type UfmSimView = z.infer<typeof UfmSimViewSchema>;

export const AddUfmFaultBodySchema = z
  .object({
    scope: UfmFaultScopeSchema.default('writes'),
    status: z.number().int().min(400).max(599).optional().describe('HTTP status to answer instead of the real reply'),
    latencyMs: z.number().int().min(1).max(120_000).optional().describe('Delay to add before the reply'),
    times: z.number().int().min(1).max(1_000).optional().describe('Requests to hit before the fault clears itself'),
  })
  .refine((body) => body.status !== undefined || body.latencyMs !== undefined, 'a fault needs a status or a latencyMs');
export type AddUfmFaultBody = z.infer<typeof AddUfmFaultBodySchema>;

export const UfmFaultsClearedReplySchema = z.object({
  faults: z.array(UfmFaultSchema).describe('Always empty'),
});
export type UfmFaultsClearedReply = z.infer<typeof UfmFaultsClearedReplySchema>;

export const UfmCreateConflictReplySchema = z.object({
  createConflict: UfmCreateConflictSchema.describe('The mode now in force'),
});
export type UfmCreateConflictReply = z.infer<typeof UfmCreateConflictReplySchema>;

export const SimUfmErrorSchema = z.object({ error: z.string().describe('Why the sim UFM refused the request') });

export const SIM_UFM_PREFIX = '/sim';

/** The ufm-sim control surface, outside the UFM REST API: served by the ufm plugin's sim server, dialed by the lab.
 *  Every route but health takes the sim credential as Basic auth. */
export const SIM_UFM_ROUTES = {
  health: { method: 'GET', path: `${SIM_UFM_PREFIX}/health` },
  state: { method: 'GET', path: `${SIM_UFM_PREFIX}/state` },
  addFault: { method: 'POST', path: `${SIM_UFM_PREFIX}/faults` },
  clearFaults: { method: 'DELETE', path: `${SIM_UFM_PREFIX}/faults` },
  setCreateConflict: { method: 'PUT', path: `${SIM_UFM_PREFIX}/create-conflict` },
} as const;
export type SimUfmRoute = (typeof SIM_UFM_ROUTES)[keyof typeof SIM_UFM_ROUTES];

export const simUfmRouteKey = (route: { method: string; path: string }): string => `${route.method} ${route.path}`;

export const simUfmAuthorization = (username: string, password: string): string =>
  `Basic ${btoa(`${username}:${password}`)}`;
