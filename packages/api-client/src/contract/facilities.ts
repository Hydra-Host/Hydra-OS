import { initContract } from '@ts-rest/core';
import { z } from 'zod';
import {
  AttachColocationZoneRequestSchema,
  ColocationDetailSchema,
  ColocationListQuerySchema,
  ColocationListResponseSchema,
  ColocationSchema,
  ColocationZoneAttachConflictSchema,
  ColocationZoneListQuerySchema,
  ColocationZoneListResponseSchema,
  CreateColocationRequestSchema,
  CreateFacilityRequestSchema,
  FacilityDetailSchema,
  FacilityListQuerySchema,
  FacilityListResponseSchema,
  FacilitySchema,
  UpdateColocationRequestSchema,
  UpdateFacilityRequestSchema,
} from '../schemas/facilities';
import { ErrorResponseSchema } from '../schemas/responses';
import { type RouteMetadata } from './metadata';
import { authedErrorResponses, authedRoleGatedErrorResponses } from './responses';

const c = initContract();

const FacilityParamSchema = z.object({ facilityId: z.string().uuid() });
const ColocationParamSchema = FacilityParamSchema.extend({ colocationId: z.string().uuid() });
const ColocationZoneParamSchema = ColocationParamSchema.extend({ zoneId: z.string().uuid() });

const internal = { visibility: 'internal' } satisfies RouteMetadata;

export const facilitiesRoutes = c.router({
  listFacilities: {
    method: 'GET',
    path: '/facilities',
    query: FacilityListQuerySchema,
    responses: { ...authedRoleGatedErrorResponses, 200: FacilityListResponseSchema },
    summary: 'List facilities',
    description:
      'Returns a paginated list of facilities (site operators) with their colocation and contact counts. Requires dcim:read.',
    metadata: internal,
  },
  getFacility: {
    method: 'GET',
    path: '/facilities/:facilityId',
    pathParams: FacilityParamSchema,
    responses: { ...authedRoleGatedErrorResponses, 200: FacilityDetailSchema, 404: ErrorResponseSchema },
    summary: 'Get facility by ID',
    description: 'Returns a single facility by its UUID together with its support contacts. Requires dcim:read.',
    metadata: internal,
  },
  createFacility: {
    method: 'POST',
    path: '/facilities',
    body: CreateFacilityRequestSchema,
    responses: {
      ...authedRoleGatedErrorResponses,
      201: FacilitySchema,
      400: ErrorResponseSchema,
      409: ErrorResponseSchema,
    },
    summary: 'Create facility',
    description: 'Creates a facility. Instance operators only. Names are unique, case-insensitive.',
    metadata: internal,
  },
  updateFacility: {
    method: 'PATCH',
    path: '/facilities/:facilityId',
    pathParams: FacilityParamSchema,
    body: UpdateFacilityRequestSchema,
    responses: {
      ...authedRoleGatedErrorResponses,
      200: FacilitySchema,
      400: ErrorResponseSchema,
      404: ErrorResponseSchema,
      409: ErrorResponseSchema,
    },
    summary: 'Update facility',
    description: 'Updates a facility by its UUID. Instance operators only. Only the supplied fields change.',
    metadata: internal,
  },
  deleteFacility: {
    method: 'DELETE',
    path: '/facilities/:facilityId',
    pathParams: FacilityParamSchema,
    body: z.object({}).optional(),
    responses: {
      ...authedRoleGatedErrorResponses,
      204: z.void(),
      404: ErrorResponseSchema,
      409: ErrorResponseSchema,
    },
    summary: 'Delete facility',
    description:
      'Soft-deletes a facility by its UUID. Instance operators only. Fails with 409 while it still has colocations or contacts.',
    metadata: internal,
  },
  listColocations: {
    method: 'GET',
    path: '/facilities/:facilityId/colocations',
    pathParams: FacilityParamSchema,
    query: ColocationListQuerySchema,
    responses: { ...authedErrorResponses, 200: ColocationListResponseSchema, 404: ErrorResponseSchema },
    summary: 'List colocations in a facility',
    description:
      'Returns a paginated list of the colocations (buildings or spaces) in a facility with their zone and contact counts.',
    metadata: internal,
  },
  getColocation: {
    method: 'GET',
    path: '/facilities/:facilityId/colocations/:colocationId',
    pathParams: ColocationParamSchema,
    responses: { ...authedErrorResponses, 200: ColocationDetailSchema, 404: ErrorResponseSchema },
    summary: 'Get colocation by ID',
    description: 'Returns a single colocation of a facility together with its support contacts.',
    metadata: internal,
  },
  createColocation: {
    method: 'POST',
    path: '/facilities/:facilityId/colocations',
    pathParams: FacilityParamSchema,
    body: CreateColocationRequestSchema,
    responses: {
      ...authedRoleGatedErrorResponses,
      201: ColocationSchema,
      400: ErrorResponseSchema,
      404: ErrorResponseSchema,
      409: ErrorResponseSchema,
    },
    summary: 'Create colocation',
    description:
      'Creates a colocation inside a facility. Instance operators only. Names are unique per facility, case-insensitive.',
    metadata: internal,
  },
  updateColocation: {
    method: 'PATCH',
    path: '/facilities/:facilityId/colocations/:colocationId',
    pathParams: ColocationParamSchema,
    body: UpdateColocationRequestSchema,
    responses: {
      ...authedRoleGatedErrorResponses,
      200: ColocationSchema,
      400: ErrorResponseSchema,
      404: ErrorResponseSchema,
      409: ErrorResponseSchema,
    },
    summary: 'Update colocation',
    description: 'Updates a colocation of a facility. Instance operators only. Only the supplied fields change.',
    metadata: internal,
  },
  deleteColocation: {
    method: 'DELETE',
    path: '/facilities/:facilityId/colocations/:colocationId',
    pathParams: ColocationParamSchema,
    body: z.object({}).optional(),
    responses: {
      ...authedRoleGatedErrorResponses,
      204: z.void(),
      404: ErrorResponseSchema,
      409: ErrorResponseSchema,
    },
    summary: 'Delete colocation',
    description:
      'Soft-deletes a colocation. Instance operators only. Fails with 409 while zones are still attached or contacts remain.',
    metadata: internal,
  },
  listColocationZones: {
    method: 'GET',
    path: '/facilities/:facilityId/colocations/:colocationId/zones',
    pathParams: ColocationParamSchema,
    query: ColocationZoneListQuerySchema,
    responses: { ...authedErrorResponses, 200: ColocationZoneListResponseSchema, 404: ErrorResponseSchema },
    summary: 'List zones attached to a colocation',
    description:
      "Returns a paginated list of the caller's zones attached to a colocation with their device and rack counts.",
    metadata: internal,
  },
  attachColocationZone: {
    method: 'POST',
    path: '/facilities/:facilityId/colocations/:colocationId/zones',
    pathParams: ColocationParamSchema,
    body: AttachColocationZoneRequestSchema,
    responses: {
      ...authedRoleGatedErrorResponses,
      204: z.void(),
      400: ErrorResponseSchema,
      404: ErrorResponseSchema,
      409: ColocationZoneAttachConflictSchema,
    },
    summary: 'Attach zone to colocation',
    description:
      "Attaches one of the caller's zones to a colocation. Instance operators only. A zone already attached to another colocation returns 409 with the current owner unless confirmMove is set.",
    metadata: internal,
  },
  detachColocationZone: {
    method: 'DELETE',
    path: '/facilities/:facilityId/colocations/:colocationId/zones/:zoneId',
    pathParams: ColocationZoneParamSchema,
    body: z.object({}).optional(),
    responses: { ...authedRoleGatedErrorResponses, 204: z.void(), 404: ErrorResponseSchema },
    summary: 'Detach zone from colocation',
    description: 'Detaches a zone from a colocation. Instance operators only.',
    metadata: internal,
  },
});
