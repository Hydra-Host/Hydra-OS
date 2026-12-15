import { z } from 'zod';
import { ErrorBodySchema } from '../schemas/common';
import {
  AddUfmFaultBodySchema,
  UfmCreateConflictReplySchema,
  UfmCreateConflictSchema,
  UfmFaultSchema,
  UfmFaultsClearedReplySchema,
  UfmSimViewSchema,
} from '../schemas/ufm';

const OFF = 'Answers 409 while the stack runs without the simulated UFM (ufmSim.enable).';

export const ufmRoutes = {
  getUfmSim: {
    method: 'GET',
    path: '/api/ufm',
    responses: { 200: UfmSimViewSchema },
    summary: 'Read the simulated UFM',
    description:
      'Partitions with their member GUIDs, active faults, the create-conflict mode and the recent UFM REST request log of the ufm-sim process. Read-only; an unreachable sim answers 200 with readError set.',
  },
  addUfmFault: {
    method: 'POST',
    path: '/api/ufm/faults',
    body: AddUfmFaultBodySchema,
    responses: { 200: UfmFaultSchema, 400: ErrorBodySchema, 409: ErrorBodySchema, 502: ErrorBodySchema },
    summary: 'Inject a fault into the simulated UFM',
    description: `Makes the sim UFM answer a status or add latency on reads, writes or both, for a number of requests or until cleared, so the plugin's retries and verification can be watched. ${OFF}`,
  },
  clearUfmFaults: {
    method: 'POST',
    path: '/api/ufm/faults/clear',
    body: z.object({}),
    responses: {
      200: UfmFaultsClearedReplySchema,
      400: ErrorBodySchema,
      409: ErrorBodySchema,
      502: ErrorBodySchema,
    },
    summary: 'Clear the simulated UFM faults',
    description: `Removes every injected fault, so the sim UFM answers normally again. ${OFF}`,
  },
  setUfmCreateConflict: {
    method: 'POST',
    path: '/api/ufm/create-conflict',
    body: z.object({ mode: UfmCreateConflictSchema }),
    responses: {
      200: UfmCreateConflictReplySchema,
      400: ErrorBodySchema,
      409: ErrorBodySchema,
      502: ErrorBodySchema,
    },
    summary: 'Set how the simulated UFM answers a repeated create',
    description: `conflict answers a create of an existing P_Key with 400, as UFM 6.25.1-7 does; upsert merges the members, as other releases do. ${OFF}`,
  },
} as const;
