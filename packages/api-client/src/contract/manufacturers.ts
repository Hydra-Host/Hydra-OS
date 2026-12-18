import { initContract } from '@ts-rest/core';
import { z } from 'zod';
import {
  CreateManufacturerRequestSchema,
  HubUpdateManufacturerRequestSchema,
  ManufacturerListQuerySchema,
  ManufacturerListResponseSchema,
  ManufacturerSchema,
} from '../schemas/manufacturers';
import { ErrorResponseSchema } from '../schemas/responses';
import { type RouteMetadata } from './metadata';
import { authedErrorResponses, authedRoleGatedErrorResponses } from './responses';

const c = initContract();

const IdParamSchema = z.object({
  id: z.string().uuid(),
});

export const manufacturersRoutes = c.router({
  listManufacturers: {
    method: 'GET',
    path: '/manufacturers',
    query: ManufacturerListQuerySchema,
    responses: { ...authedErrorResponses, 200: ManufacturerListResponseSchema, 400: ErrorResponseSchema },
    summary: 'List manufacturers',
    description: 'Returns a paginated list of hardware manufacturers with their device model counts.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },
  getManufacturer: {
    method: 'GET',
    path: '/manufacturers/:id',
    pathParams: IdParamSchema,
    responses: { ...authedErrorResponses, 200: ManufacturerSchema, 400: ErrorResponseSchema, 404: ErrorResponseSchema },
    summary: 'Get manufacturer by ID',
    description:
      'Returns a single manufacturer by its UUID with its device model count. Vendor support contacts are operator data and only exposed through the admin API.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },
  createManufacturer: {
    method: 'POST',
    path: '/manufacturers',
    body: CreateManufacturerRequestSchema,
    responses: {
      ...authedRoleGatedErrorResponses,
      201: ManufacturerSchema,
      400: ErrorResponseSchema,
      409: ErrorResponseSchema,
    },
    summary: 'Create manufacturer',
    description:
      'Creates a manufacturer. The slug is derived from the name unless supplied; names and slugs are unique. Manufacturers are shared by every organization, so this requires the operator-scope manufacturer:create permission.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },
  updateManufacturer: {
    method: 'PATCH',
    path: '/manufacturers/:id',
    pathParams: IdParamSchema,
    body: HubUpdateManufacturerRequestSchema,
    responses: {
      ...authedRoleGatedErrorResponses,
      200: ManufacturerSchema,
      400: ErrorResponseSchema,
      404: ErrorResponseSchema,
      409: ErrorResponseSchema,
    },
    summary: 'Update manufacturer',
    description:
      'Updates a manufacturer by its UUID. The body must set at least one field. Renaming without an explicit slug re-derives the slug. Requires the operator-scope manufacturer:update permission.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },
  deleteManufacturer: {
    method: 'DELETE',
    path: '/manufacturers/:id',
    pathParams: IdParamSchema,
    body: z.object({}).optional(),
    responses: {
      ...authedRoleGatedErrorResponses,
      204: z.void(),
      400: ErrorResponseSchema,
      404: ErrorResponseSchema,
      409: ErrorResponseSchema,
    },
    summary: 'Delete manufacturer',
    description:
      'Deletes a manufacturer by its UUID together with its contacts. Refused with 409 while any device model names the manufacturer. Requires the operator-scope manufacturer:delete permission.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },
});
