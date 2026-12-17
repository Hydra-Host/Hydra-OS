import { initContract } from '@ts-rest/core';
import { z } from 'zod';
import {
  OperatorEnableMaintenanceRequestSchema,
  OperatorServerMaintenanceHistoryResponseSchema,
  OperatorServerMaintenanceStatusResponseSchema,
  OperatorUpdateMaintenanceRequestSchema,
  OperatorZoneMaintenanceHistoryResponseSchema,
  OperatorZoneMaintenanceStatusResponseSchema,
} from '../schemas/operator-maintenance';
import { ErrorResponseSchema } from '../schemas/responses';
import { type RouteMetadata } from './metadata';
import { authedRoleGatedErrorResponses } from './responses';

const c = initContract();

const serverParams = z.object({ id: z.string().uuid().describe('Server (device) ID') });
const zoneParams = z.object({ zoneId: z.string().describe('Zone ID') });
const internal = { visibility: 'internal' } satisfies RouteMetadata;

export const operatorMaintenanceRoutes = c.router({
  operatorEnableServerMaintenance: {
    method: 'POST',
    path: '/operator/servers/:id/maintenance/enable',
    pathParams: serverParams,
    body: OperatorEnableMaintenanceRequestSchema,
    responses: {
      ...authedRoleGatedErrorResponses,
      200: OperatorServerMaintenanceStatusResponseSchema,
      404: ErrorResponseSchema,
      409: ErrorResponseSchema,
    },
    summary: 'Enable maintenance mode for a server',
    description:
      'Opens a maintenance window on the server, independent of its zone. Refused with 409 if a window is already open. Restricted to the operator audience; requires admin.servers:maintenance.',
    metadata: internal,
  },
  operatorDisableServerMaintenance: {
    method: 'POST',
    path: '/operator/servers/:id/maintenance/disable',
    pathParams: serverParams,
    body: z.object({}),
    responses: {
      ...authedRoleGatedErrorResponses,
      200: OperatorServerMaintenanceStatusResponseSchema,
      404: ErrorResponseSchema,
    },
    summary: 'Disable maintenance mode for a server',
    description:
      'Closes the open maintenance window on the server. Answers 404 if no window is open. Restricted to the operator audience; requires admin.servers:maintenance.',
    metadata: internal,
  },
  operatorGetServerMaintenance: {
    method: 'GET',
    path: '/operator/servers/:id/maintenance',
    pathParams: serverParams,
    responses: {
      ...authedRoleGatedErrorResponses,
      200: OperatorServerMaintenanceStatusResponseSchema,
      404: ErrorResponseSchema,
    },
    summary: 'Get active maintenance status for a server',
    description:
      'Returns the open maintenance window of the server, or null when it has none. Restricted to the operator audience; requires admin.servers:read.',
    metadata: internal,
  },
  operatorListServerMaintenanceHistory: {
    method: 'GET',
    path: '/operator/servers/:id/maintenance/history',
    pathParams: serverParams,
    responses: {
      ...authedRoleGatedErrorResponses,
      200: OperatorServerMaintenanceHistoryResponseSchema,
      404: ErrorResponseSchema,
    },
    summary: 'Get full maintenance history for a server',
    description:
      'Returns every maintenance window of the server, newest first. Restricted to the operator audience; requires admin.servers:read.',
    metadata: internal,
  },
  operatorUpdateServerMaintenance: {
    method: 'PATCH',
    path: '/operator/servers/:id/maintenance',
    pathParams: serverParams,
    body: OperatorUpdateMaintenanceRequestSchema,
    responses: {
      ...authedRoleGatedErrorResponses,
      200: OperatorServerMaintenanceStatusResponseSchema,
      404: ErrorResponseSchema,
    },
    summary: 'Update the active maintenance record for a server',
    description:
      'Updates the reason, expected end time, or customer-facing message of the open window without closing and reopening it. Answers 404 if no window is open. Restricted to the operator audience; requires admin.servers:maintenance.',
    metadata: internal,
  },
  operatorEnableZoneMaintenance: {
    method: 'POST',
    path: '/operator/zones/:zoneId/maintenance/enable',
    pathParams: zoneParams,
    body: OperatorEnableMaintenanceRequestSchema,
    responses: {
      ...authedRoleGatedErrorResponses,
      200: OperatorZoneMaintenanceStatusResponseSchema,
      404: ErrorResponseSchema,
      409: ErrorResponseSchema,
    },
    summary: 'Enable maintenance mode for a zone',
    description:
      'Opens a maintenance window on the zone, which also blocks provisions, reprovisions, power actions, and rescue mode for every server in it. Refused with 409 if a window is already open. Restricted to the operator audience; requires admin.zones:maintenance.',
    metadata: internal,
  },
  operatorDisableZoneMaintenance: {
    method: 'POST',
    path: '/operator/zones/:zoneId/maintenance/disable',
    pathParams: zoneParams,
    body: z.object({}),
    responses: {
      ...authedRoleGatedErrorResponses,
      200: OperatorZoneMaintenanceStatusResponseSchema,
      404: ErrorResponseSchema,
    },
    summary: 'Disable maintenance mode for a zone',
    description:
      'Closes the open maintenance window on the zone. Answers 404 if no window is open. Restricted to the operator audience; requires admin.zones:maintenance.',
    metadata: internal,
  },
  operatorGetZoneMaintenance: {
    method: 'GET',
    path: '/operator/zones/:zoneId/maintenance',
    pathParams: zoneParams,
    responses: {
      ...authedRoleGatedErrorResponses,
      200: OperatorZoneMaintenanceStatusResponseSchema,
      404: ErrorResponseSchema,
    },
    summary: 'Get active maintenance status for a zone',
    description:
      'Returns the open maintenance window of the zone, or null when it has none. Restricted to the operator audience; requires admin.zones:read.',
    metadata: internal,
  },
  operatorListZoneMaintenanceHistory: {
    method: 'GET',
    path: '/operator/zones/:zoneId/maintenance/history',
    pathParams: zoneParams,
    responses: {
      ...authedRoleGatedErrorResponses,
      200: OperatorZoneMaintenanceHistoryResponseSchema,
      404: ErrorResponseSchema,
    },
    summary: 'Get full maintenance history for a zone',
    description:
      'Returns every maintenance window of the zone, newest first. Restricted to the operator audience; requires admin.zones:read.',
    metadata: internal,
  },
  operatorUpdateZoneMaintenance: {
    method: 'PATCH',
    path: '/operator/zones/:zoneId/maintenance',
    pathParams: zoneParams,
    body: OperatorUpdateMaintenanceRequestSchema,
    responses: {
      ...authedRoleGatedErrorResponses,
      200: OperatorZoneMaintenanceStatusResponseSchema,
      404: ErrorResponseSchema,
    },
    summary: 'Update the active maintenance record for a zone',
    description:
      'Updates the reason, expected end time, or customer-facing message of the open window without closing and reopening it. Answers 404 if no window is open. Restricted to the operator audience; requires admin.zones:maintenance.',
    metadata: internal,
  },
});
