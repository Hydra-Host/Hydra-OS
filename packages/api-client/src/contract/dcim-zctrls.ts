import { initContract } from '@ts-rest/core';
import { z } from 'zod';
import {
  UpdateZoneControllerRequestSchema,
  ZoneControllerEgressResponseSchema,
  ZoneControllerResponseSchema,
  ZoneControllersQuerySchema,
} from '../schemas/dcim-zctrls';
import { createPaginatedResponseSchema } from '../schemas/pagination';
import { ErrorResponseSchema } from '../schemas/responses';
import { type RouteMetadata } from './metadata';
import { authedErrorResponses, authedRoleGatedErrorResponses } from './responses';

const c = initContract();

export const dcimZctrlsRoutes = c.router({
  // `public` is paired with a mounted handler in apps/api: the public document is generated from the
  // contract, so publishing a route without one would advertise a 404.
  getZctrls: {
    method: 'GET',
    path: '/zctrls',
    query: ZoneControllersQuerySchema,
    responses: {
      ...authedErrorResponses,
      200: createPaginatedResponseSchema(ZoneControllerResponseSchema),
    },
    summary: 'Get all zone controllers for the current organization',
    description:
      'Returns a paginated list of zone controllers registered to the current organization, filtered by zone, rack, device model, manufacturer, status, tags or rack placement. Zone controllers run the services that connect infrastructure to the platform.',
    metadata: { visibility: 'public' } satisfies RouteMetadata,
  },

  getZctrlEgress: {
    method: 'GET',
    path: '/zctrls/egress',
    responses: {
      ...authedRoleGatedErrorResponses,
      200: ZoneControllerEgressResponseSchema,
    },
    summary: 'Get the public egress networks of the zone controllers of approved zones',
    description:
      'Returns the public IPv4 networks that the zone controllers of approved zones of every organization egress from: the NAT prefixes of their zones, the WAN addresses they report, and the public addresses on their interfaces. Requires the operator-scope zctrl-egress:read permission, which only the operator audience or an API key of the staff organization with the operator-scope grant holds.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },

  getZctrlById: {
    method: 'GET',
    path: '/zctrls/:zctrlId',
    pathParams: z.object({ zctrlId: z.string() }),
    responses: {
      ...authedErrorResponses,
      200: ZoneControllerResponseSchema,
      404: ErrorResponseSchema,
    },
    summary: 'Get zone controller by ID',
    description:
      'Returns the full zone controller record for the given ID. Returns 404 if the zone controller does not exist or does not belong to the current organization.',
    metadata: { visibility: 'public' } satisfies RouteMetadata,
  },

  updateZctrl: {
    method: 'PATCH',
    path: '/zctrls/:zctrlId',
    pathParams: z.object({ zctrlId: z.string() }),
    body: UpdateZoneControllerRequestSchema,
    responses: {
      ...authedErrorResponses,
      200: ZoneControllerResponseSchema,
      400: ErrorResponseSchema,
      404: ErrorResponseSchema,
      409: ErrorResponseSchema,
    },
    summary: 'Update zone controller',
    description:
      'Updates the shared device fields of a zone controller (nickname, serials, asset tag, description, status, model). The name and zone are fixed. A serial or asset tag already on another live device returns 409.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },

  // Retired path kept for one release: old clients still call /bridges. Same handler, same shapes.
  /** @deprecated Use `getZctrls`. Serves the same response at the retired `/bridges` path. */
  getBridges: {
    method: 'GET',
    path: '/bridges',
    query: ZoneControllersQuerySchema,
    responses: {
      ...authedErrorResponses,
      200: createPaginatedResponseSchema(ZoneControllerResponseSchema),
    },
    summary: 'Deprecated: use GET /zctrls instead',
    description:
      'Deprecated. This path keeps working for one release. Use `GET /zctrls` instead: it serves the same paginated zone controller list from the same handler and is published in the generated API reference.',
    deprecated: true,
    metadata: { visibility: 'public' } satisfies RouteMetadata,
  },

  /** @deprecated Use `getZctrlById`. Serves the same response at the retired `/bridges/:bridgeId` path. */
  getBridgeById: {
    method: 'GET',
    path: '/bridges/:bridgeId',
    pathParams: z.object({ bridgeId: z.string() }),
    responses: {
      ...authedErrorResponses,
      200: ZoneControllerResponseSchema,
      404: ErrorResponseSchema,
    },
    summary: 'Deprecated: use GET /zctrls/:zctrlId instead',
    description:
      'Deprecated. This path keeps working for one release. Use `GET /zctrls/:zctrlId` instead: it serves the same zone controller record from the same handler and is published in the generated API reference.',
    deprecated: true,
    metadata: { visibility: 'public' } satisfies RouteMetadata,
  },
});
