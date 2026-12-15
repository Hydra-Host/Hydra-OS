import { API_PREFIX } from '@hydrahost/plugin-sdk';
import { initContract } from '@ts-rest/core';
import { z } from 'zod';

import {
  NetrisErrorResponseSchema,
  NetrisNetworkTypeSchema,
  NetrisZoneMappingListSchema,
  SetZoneServerClusterTemplateRequestSchema,
  SetZoneSiteRequestSchema,
  ZoneServerClusterTemplateSchema,
  ZoneSiteSchema,
} from './schemas';

const c = initContract();

const ZonePathParamsSchema = z.object({
  zoneId: z.string().uuid().describe('Zone UUID, of a zone that any organization owns.'),
});

const ZoneTemplatePathParamsSchema = ZonePathParamsSchema.extend({ networkType: NetrisNetworkTypeSchema });

const AUDIENCE =
  'an instance operator or a member of the admin organization (HYDRAOS_OPERATOR_ORG_ID), and works on a zone of any organization.';

export const contractFragment = c.router(
  {
    netrisListZoneMappings: {
      method: 'GET',
      path: '/plugins/netris/zones',
      responses: { 200: NetrisZoneMappingListSchema, 403: NetrisErrorResponseSchema },
      summary: 'List the Netris mappings of every zone',
      description: `Returns every active zone of every organization with the Netris site and the server cluster templates mapped to it. A zone with no stored site or template resolves it by name. Requires the netris:read permission and ${AUDIENCE}`,
      metadata: { visibility: 'internal' as const },
    },
    netrisSetZoneSite: {
      method: 'PUT',
      path: '/plugins/netris/zones/:zoneId/site',
      pathParams: ZonePathParamsSchema,
      body: SetZoneSiteRequestSchema,
      responses: {
        200: ZoneSiteSchema,
        400: NetrisErrorResponseSchema,
        403: NetrisErrorResponseSchema,
        404: NetrisErrorResponseSchema,
        409: NetrisErrorResponseSchema,
      },
      summary: 'Map a zone to a Netris site',
      description: `Stores the Netris site of a zone, replacing any earlier mapping. Returns 400 for a site id Netris does not list, 404 for a zone that is not active, and 409 when the zone already has a VPC and the call would move it to another site. Requires the netris:manage-mappings permission and ${AUDIENCE}`,
      metadata: { visibility: 'internal' as const },
    },
    netrisDeleteZoneSite: {
      method: 'DELETE',
      path: '/plugins/netris/zones/:zoneId/site',
      pathParams: ZonePathParamsSchema,
      responses: {
        204: c.noBody(),
        403: NetrisErrorResponseSchema,
        404: NetrisErrorResponseSchema,
        409: NetrisErrorResponseSchema,
      },
      summary: 'Remove the Netris site mapping of a zone',
      description: `Deletes the stored site of a zone, so the next provision finds the site by its S-<uuidSuffix> name and stores its id. Returns 404 for a zone that is not active or has no mapping, and 409 when the zone already has a VPC. Requires the netris:manage-mappings permission and ${AUDIENCE}`,
      metadata: { visibility: 'internal' as const },
    },
    netrisSetZoneServerClusterTemplate: {
      method: 'PUT',
      path: '/plugins/netris/zones/:zoneId/server-cluster-templates/:networkType',
      pathParams: ZoneTemplatePathParamsSchema,
      body: SetZoneServerClusterTemplateRequestSchema,
      responses: {
        200: ZoneServerClusterTemplateSchema,
        400: NetrisErrorResponseSchema,
        403: NetrisErrorResponseSchema,
        404: NetrisErrorResponseSchema,
      },
      summary: 'Map a zone and network type to a Netris server cluster template',
      description: `Stores the Netris server cluster template that new server clusters of a zone are created from for one east/west network type, replacing any earlier mapping. Server clusters that already exist keep their template. Returns 400 for a template id Netris does not list and 404 for a zone that is not active. Requires the netris:manage-mappings permission and ${AUDIENCE}`,
      metadata: { visibility: 'internal' as const },
    },
    netrisDeleteZoneServerClusterTemplate: {
      method: 'DELETE',
      path: '/plugins/netris/zones/:zoneId/server-cluster-templates/:networkType',
      pathParams: ZoneTemplatePathParamsSchema,
      responses: { 204: c.noBody(), 403: NetrisErrorResponseSchema, 404: NetrisErrorResponseSchema },
      summary: 'Remove a Netris server cluster template mapping of a zone',
      description: `Deletes the stored template of a zone for one network type, so the next new server cluster finds the template named <networkType>-<uuidSuffix> and stores its id. Returns 404 for a zone that is not active or has no mapping for the type. Requires the netris:manage-mappings permission and ${AUDIENCE}`,
      metadata: { visibility: 'internal' as const },
    },
  },
  { pathPrefix: API_PREFIX },
);
