import { initContract } from '@ts-rest/core';
import { z } from 'zod';
import { ErrorResponseSchema } from '../schemas/responses';
import {
  CreateTagRequestSchema,
  ObjectTagsResponseSchema,
  ReplaceObjectTagsRequestSchema,
  TagAssignmentInputSchema,
  TagAssignmentListQuerySchema,
  TagAssignmentListResponseSchema,
  TagAssignmentSchema,
  TagFilterOptionsQuerySchema,
  TagFilterOptionsResponseSchema,
  TagListQuerySchema,
  TagListResponseSchema,
  TagSchema,
  TagWithCountsSchema,
  UpdateTagRequestSchema,
} from '../schemas/tags';
import { type RouteMetadata } from './metadata';
import { authedErrorResponses } from './responses';

const c = initContract();

const IdParamSchema = z.object({
  id: z.string().uuid(),
});

export const tagsRoutes = c.router({
  listTags: {
    method: 'GET',
    path: '/tags',
    query: TagListQuerySchema,
    responses: { ...authedErrorResponses, 200: TagListResponseSchema },
    summary: 'List tags',
    description:
      'Returns a paginated list of the tags visible to the caller (own organization plus global) with assignment counts, optionally only those used on one object type.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },
  listTagFilterOptions: {
    method: 'GET',
    path: '/tags/filter-options',
    query: TagFilterOptionsQuerySchema,
    responses: { ...authedErrorResponses, 200: TagFilterOptionsResponseSchema },
    summary: 'List tag filter options',
    description:
      'Returns every tag visible to the caller that is used on at least one object of the given type, with that count and no pagination, for list-page tag filters.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },
  getTag: {
    method: 'GET',
    path: '/tags/:id',
    pathParams: IdParamSchema,
    responses: { ...authedErrorResponses, 200: TagWithCountsSchema, 404: ErrorResponseSchema },
    summary: 'Get tag by ID',
    description: 'Returns a single tag by its UUID together with its assignment counts.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },
  createTag: {
    method: 'POST',
    path: '/tags',
    body: CreateTagRequestSchema,
    responses: { ...authedErrorResponses, 201: TagSchema, 400: ErrorResponseSchema, 409: ErrorResponseSchema },
    summary: 'Create tag',
    description: 'Creates a new tag within an organization.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },
  updateTag: {
    method: 'PATCH',
    path: '/tags/:id',
    pathParams: IdParamSchema,
    body: UpdateTagRequestSchema,
    responses: {
      ...authedErrorResponses,
      200: TagSchema,
      400: ErrorResponseSchema,
      404: ErrorResponseSchema,
      409: ErrorResponseSchema,
    },
    summary: 'Update tag',
    description: 'Updates an existing tag by its UUID.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },
  deleteTag: {
    method: 'DELETE',
    path: '/tags/:id',
    pathParams: IdParamSchema,
    body: z.object({}).optional(),
    responses: { ...authedErrorResponses, 204: z.void(), 404: ErrorResponseSchema },
    summary: 'Delete tag',
    description: 'Deletes a tag by its UUID.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },
  listTagAssignments: {
    method: 'GET',
    path: '/tags/:id/assignments',
    pathParams: IdParamSchema,
    query: TagAssignmentListQuerySchema,
    responses: { ...authedErrorResponses, 200: TagAssignmentListResponseSchema, 404: ErrorResponseSchema },
    summary: 'List objects carrying a tag',
    description:
      'Returns a paginated list of the objects tagged with this tag, resolved to their display names, optionally limited to one object type. Only objects visible to the caller are listed.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },
  assignTag: {
    method: 'POST',
    path: '/tags/:id/assignments',
    pathParams: IdParamSchema,
    body: TagAssignmentInputSchema,
    responses: { ...authedErrorResponses, 201: TagAssignmentSchema, 404: ErrorResponseSchema },
    summary: 'Assign tag to an object',
    description:
      'Tags one object. Idempotent: assigning an already-present tag succeeds. 404 when the tag or the object is not visible to the caller.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },
  getObjectTags: {
    method: 'GET',
    path: '/tags/objects/:objectType/:objectId',
    pathParams: TagAssignmentInputSchema,
    responses: { ...authedErrorResponses, 200: ObjectTagsResponseSchema, 404: ErrorResponseSchema },
    summary: 'Get the tags on an object',
    description:
      'Returns the tags assigned to one object together with every tag the caller could assign to it. 404 when the object is not visible to the caller.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },
  replaceObjectTags: {
    method: 'PUT',
    path: '/tags/objects/:objectType/:objectId',
    pathParams: TagAssignmentInputSchema,
    body: ReplaceObjectTagsRequestSchema,
    responses: {
      ...authedErrorResponses,
      200: ObjectTagsResponseSchema,
      400: ErrorResponseSchema,
      404: ErrorResponseSchema,
      409: ErrorResponseSchema,
    },
    summary: 'Replace the tags on an object',
    description:
      'Sets the full tag set of one object in a single transaction and returns the new assigned and available lists. 400 when a tag is not visible to the caller, 404 when the object is not, 409 when a concurrent tag update conflicts after retries.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },
  unassignTag: {
    method: 'DELETE',
    path: '/tags/:id/assignments/:objectType/:objectId',
    pathParams: IdParamSchema.merge(TagAssignmentInputSchema),
    body: z.object({}).optional(),
    responses: { ...authedErrorResponses, 204: z.void(), 404: ErrorResponseSchema },
    summary: 'Remove tag from an object',
    description:
      'Untags one object. Idempotent: removing an absent tag succeeds. 404 when the tag or the object is not visible to the caller.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },
});
