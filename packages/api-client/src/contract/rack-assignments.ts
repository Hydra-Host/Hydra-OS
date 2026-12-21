import { initContract } from '@ts-rest/core';
import { z } from 'zod';
import {
  CreateDcimRackAssignmentRequestSchema,
  DcimRackAssignmentListQuerySchema,
  DcimRackAssignmentListResponseSchema,
  DcimRackAssignmentSchema,
  RackableDeviceListQuerySchema,
  RackableDeviceListResponseSchema,
  UpdateDcimRackAssignmentRequestSchema,
} from '../schemas/dcim';
import { ErrorResponseSchema } from '../schemas/responses';
import { type RouteMetadata } from './metadata';
import { authedErrorResponses } from './responses';

const c = initContract();
const IdParamSchema = z.object({ id: z.string().uuid() });

export const rackAssignmentsRoutes = c.router({
  listRackableDevices: {
    method: 'GET',
    path: '/dcim/racks/:id/rackable-devices',
    pathParams: IdParamSchema,
    query: RackableDeviceListQuerySchema,
    responses: { ...authedErrorResponses, 200: RackableDeviceListResponseSchema, 404: ErrorResponseSchema },
    summary: 'List devices that can be racked here',
    description:
      "Returns devices of any role in the rack's zone that are not racked yet, for the assign-device picker.",
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },
  listDcimRackAssignments: {
    method: 'GET',
    path: '/dcim/rack-assignments',
    query: DcimRackAssignmentListQuerySchema,
    responses: { ...authedErrorResponses, 200: DcimRackAssignmentListResponseSchema, 404: ErrorResponseSchema },
    summary: 'List rack assignments',
    description: 'Returns the devices racked in one rack with their position, face, and height, lowest unit first.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },
  assignDeviceToRack: {
    method: 'POST',
    path: '/dcim/rack-assignments',
    body: CreateDcimRackAssignmentRequestSchema,
    responses: {
      ...authedErrorResponses,
      201: DcimRackAssignmentSchema,
      400: ErrorResponseSchema,
      404: ErrorResponseSchema,
      409: ErrorResponseSchema,
    },
    summary: 'Rack a device',
    description:
      'Places a device in a rack of its zone at a position and face, or without a position for a 0U device. Rejects positions outside the rack and overlaps with other devices on the same face.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },
  updateRackAssignment: {
    method: 'PATCH',
    path: '/dcim/rack-assignments/:id',
    pathParams: IdParamSchema,
    body: UpdateDcimRackAssignmentRequestSchema,
    responses: {
      ...authedErrorResponses,
      200: DcimRackAssignmentSchema,
      400: ErrorResponseSchema,
      404: ErrorResponseSchema,
      409: ErrorResponseSchema,
    },
    summary: 'Move a racked device',
    description: 'Changes the position, face, or height of a racked device within its rack.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },
  unassignDeviceFromRack: {
    method: 'DELETE',
    path: '/dcim/rack-assignments/:id',
    pathParams: IdParamSchema,
    body: z.object({}).optional(),
    responses: { ...authedErrorResponses, 204: z.void(), 404: ErrorResponseSchema },
    summary: 'Unrack a device',
    description:
      'Removes a device from its rack; the device stays in its zone as unracked. The assignment row is kept as soft deleted and is reused when the device is racked again.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },
});
