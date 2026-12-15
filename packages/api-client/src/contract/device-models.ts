import { initContract } from '@ts-rest/core';
import { z } from 'zod';
import {
  CreateDeviceModelRequestSchema,
  DeviceModelDetailSchema,
  DeviceModelListQuerySchema,
  DeviceModelListResponseSchema,
  DeviceModelSchema,
  UpdateDeviceModelRequestSchema,
} from '../schemas/device-models';
import { ErrorResponseSchema } from '../schemas/responses';
import { type RouteMetadata } from './metadata';
import { authedErrorResponses, authedRoleGatedErrorResponses } from './responses';

const c = initContract();

const IdParamSchema = z.object({
  id: z.string().uuid(),
});

export const deviceModelsRoutes = c.router({
  listDeviceModels: {
    method: 'GET',
    path: '/device-models',
    query: DeviceModelListQuerySchema,
    responses: { ...authedErrorResponses, 200: DeviceModelListResponseSchema },
    summary: 'List device models',
    description:
      'Returns a paginated list of device models with their manufacturer and device count, sorted by manufacturer then model.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },
  getDeviceModel: {
    method: 'GET',
    path: '/device-models/:id',
    pathParams: IdParamSchema,
    responses: { ...authedErrorResponses, 200: DeviceModelDetailSchema, 404: ErrorResponseSchema },
    summary: 'Get device model by ID',
    description: 'Returns a single device model by its UUID, with its live devices counted per role.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },
  createDeviceModel: {
    method: 'POST',
    path: '/device-models',
    body: CreateDeviceModelRequestSchema,
    responses: {
      ...authedRoleGatedErrorResponses,
      201: DeviceModelSchema,
      400: ErrorResponseSchema,
      409: ErrorResponseSchema,
    },
    summary: 'Create device model',
    description:
      'Creates a new device model definition. Device models are shared by every organization, so this requires the operator-scope device-model:create permission.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },
  updateDeviceModel: {
    method: 'PATCH',
    path: '/device-models/:id',
    pathParams: IdParamSchema,
    body: UpdateDeviceModelRequestSchema,
    responses: {
      ...authedRoleGatedErrorResponses,
      200: DeviceModelSchema,
      400: ErrorResponseSchema,
      404: ErrorResponseSchema,
      409: ErrorResponseSchema,
    },
    summary: 'Update device model',
    description:
      'Updates an existing device model by its UUID. A new manufacturer or model re-derives the slug the zone controller uses. Requires the operator-scope device-model:update permission.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },
  deleteDeviceModel: {
    method: 'DELETE',
    path: '/device-models/:id',
    pathParams: IdParamSchema,
    body: z.object({}).optional(),
    responses: {
      ...authedRoleGatedErrorResponses,
      204: z.void(),
      404: ErrorResponseSchema,
      409: ErrorResponseSchema,
    },
    summary: 'Delete device model',
    description:
      'Deletes a device model by its UUID. Refused with 409 while any device still uses the model. Requires the operator-scope device-model:delete permission.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },
});
