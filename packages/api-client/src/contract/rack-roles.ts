import { initContract } from '@ts-rest/core';
import { z } from 'zod';
import {
  CreateDcimRackRoleRequestSchema,
  DcimRackRoleListQuerySchema,
  DcimRackRoleListResponseSchema,
  DcimRackRoleSchema,
  UpdateDcimRackRoleRequestSchema,
} from '../schemas/rack-roles';
import { ErrorResponseSchema } from '../schemas/responses';
import { type RouteMetadata } from './metadata';
import { authedErrorResponses } from './responses';

const c = initContract();
const IdParamSchema = z.object({ id: z.string().uuid() });

export const rackRolesRoutes = c.router({
  listDcimRackRoles: {
    method: 'GET',
    path: '/dcim/rack-roles',
    query: DcimRackRoleListQuerySchema,
    responses: { ...authedErrorResponses, 200: DcimRackRoleListResponseSchema },
    summary: 'List rack roles',
    description: 'Returns a paginated list of rack roles, searchable by name or slug.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },
  getDcimRackRole: {
    method: 'GET',
    path: '/dcim/rack-roles/:id',
    pathParams: IdParamSchema,
    responses: { ...authedErrorResponses, 200: DcimRackRoleSchema, 404: ErrorResponseSchema },
    summary: 'Get rack role by ID',
    description: 'Returns a single rack role by its UUID.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },
  createDcimRackRole: {
    method: 'POST',
    path: '/dcim/rack-roles',
    body: CreateDcimRackRoleRequestSchema,
    responses: { ...authedErrorResponses, 201: DcimRackRoleSchema, 400: ErrorResponseSchema },
    summary: 'Create rack role',
    description: 'Creates a new rack role definition.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },
  updateDcimRackRole: {
    method: 'PATCH',
    path: '/dcim/rack-roles/:id',
    pathParams: IdParamSchema,
    body: UpdateDcimRackRoleRequestSchema,
    responses: { ...authedErrorResponses, 200: DcimRackRoleSchema, 400: ErrorResponseSchema, 404: ErrorResponseSchema },
    summary: 'Update rack role',
    description: 'Updates an existing rack role by its UUID.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },
  deleteDcimRackRole: {
    method: 'DELETE',
    path: '/dcim/rack-roles/:id',
    pathParams: IdParamSchema,
    body: z.object({}).optional(),
    responses: { ...authedErrorResponses, 204: z.void(), 404: ErrorResponseSchema, 409: ErrorResponseSchema },
    summary: 'Delete rack role',
    description: 'Deletes a rack role by its UUID. Refused with 409 while any rack, of any tenant, still has the role.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },
});
