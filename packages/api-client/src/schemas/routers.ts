import { RouterPowerStatus } from '@repo/database/enums';
import { z } from 'zod';
import { ASN_MAX, ASN_MIN, ASN_RANGE_MESSAGE } from './asn';
import { BooleanQueryParamSchema } from './common';
import { DeviceCoreSchema, DeviceCoreUpdateSchema, DeviceListFiltersSchema, roleDescriptorSchema } from './device-core';
import { PaginationQuerySchema, createPaginatedResponseSchema } from './pagination';
import { zodEnumFromPrisma } from './prisma-enum';

export const RouterPowerStatusSchema = zodEnumFromPrisma(RouterPowerStatus);
export type { RouterPowerStatus };

// Router type has no enum, so every writer uses this rule and the same examples.
export const ROUTER_TYPE_EXAMPLES = 'edge, core, border or internal';
export const RouterTypeSchema = roleDescriptorSchema('Router type', ROUTER_TYPE_EXAMPLES);

export const RouterSchema = z.object({
  deviceId: z.string().uuid().describe('Device UUID — the identifier for the Router-role device.'),
  name: z.string().describe('Device hostname.'),
  nickname: z.string().nullable().describe('Operator-supplied display nickname.'),
  powerStatus: RouterPowerStatusSchema.nullable().describe('Observed power state; null when never reported.'),
  routerType: z.string().nullable().describe(`Router type, e.g. ${ROUTER_TYPE_EXAMPLES}.`),
  bgpAsn: z.number().int().nullable().describe('BGP autonomous system number this router announces from.'),
  ...DeviceCoreSchema.shape,
  deletedAt: z.coerce
    .date()
    .nullable()
    .describe('Decommissioning marker — non-null means the router has been decommissioned (soft-deleted).'),
  createdAt: z.coerce.date().describe('Creation timestamp.'),
  updatedAt: z.coerce.date().describe('Last update timestamp.'),
});
export type Router = z.infer<typeof RouterSchema>;

export const UpdateRouterRequestSchema = DeviceCoreUpdateSchema.extend({
  routerType: RouterTypeSchema.nullable().optional(),
  bgpAsn: z
    .number()
    .int()
    .min(ASN_MIN, ASN_RANGE_MESSAGE)
    .max(ASN_MAX, ASN_RANGE_MESSAGE)
    .nullable()
    .optional()
    .describe(`BGP autonomous system number this router announces from (${ASN_MIN}-${ASN_MAX}, RFC 6793).`),
  powerStatus: RouterPowerStatusSchema.nullable().optional().describe('Observed power state.'),
});
export type UpdateRouterRequest = z.infer<typeof UpdateRouterRequestSchema>;

export const RoutersQuerySchema = PaginationQuerySchema.merge(DeviceListFiltersSchema).extend({
  decommissioned: BooleanQueryParamSchema.optional().describe(
    'When true, list decommissioned (soft-deleted) routers instead.',
  ),
});
export type RoutersQuery = z.infer<typeof RoutersQuerySchema>;

export const RouterListResponseSchema = createPaginatedResponseSchema(RouterSchema);
export type RouterListResponse = z.infer<typeof RouterListResponseSchema>;
