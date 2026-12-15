import { PduPowerStatus } from '@repo/database/enums';
import { z } from 'zod';
import { BooleanQueryParamSchema, INT4_MAX } from './common';
import { DcimFeedSideSchema } from './dcim';
import { DeviceCoreSchema, DeviceCoreUpdateSchema, DeviceListFiltersSchema } from './device-core';
import { PaginationQuerySchema, createPaginatedResponseSchema } from './pagination';
import { zodEnumFromPrisma } from './prisma-enum';
import { PowerPortSummarySchema } from './summaries';

export const PduPowerStatusSchema = zodEnumFromPrisma(PduPowerStatus);
export type { PduPowerStatus };

const pduVoltageType = z.string().trim().max(32);

export const PduVoltageTypeInputSchema = pduVoltageType.min(1);

export const PduVoltageTypeFormInputSchema = pduVoltageType.describe(
  'Optional voltage-class form input: empty, or up to 32 characters after trimming',
);

export const PduSchema = z.object({
  deviceId: z.string().uuid().describe('Device UUID — the identifier for the PDU-role device.'),
  name: z.string().describe('Device hostname.'),
  nickname: z.string().nullable().describe('Operator-supplied display nickname.'),
  powerStatus: PduPowerStatusSchema.nullable().describe('Observed power state; null when never reported.'),
  outletCount: z.number().int().nullable().describe('Total switched outlets on the unit.'),
  ratedAmperage: z.number().int().nullable().describe('Total rated amperage at the inlet.'),
  voltageType: z.string().nullable().describe('Nominal voltage class (e.g. 120V, 208V, 240V, 400V).'),
  switchable: z
    .boolean()
    .nullable()
    .describe('Whether the PDU has a web UI that manages its outlets; null when unknown.'),
  ...DeviceCoreSchema.shape,
  deletedAt: z.coerce
    .date()
    .nullable()
    .describe('Decommissioning marker — non-null means the PDU has been decommissioned (soft-deleted).'),
  createdAt: z.coerce.date().describe('Creation timestamp.'),
  updatedAt: z.coerce.date().describe('Last update timestamp.'),
});
export type Pdu = z.infer<typeof PduSchema>;

export const UpdatePduRequestSchema = DeviceCoreUpdateSchema.extend({
  outletCount: z
    .number()
    .int()
    .min(0)
    .max(INT4_MAX)
    .nullable()
    .optional()
    .describe('Total switched outlets on the unit.'),
  ratedAmperage: z
    .number()
    .int()
    .min(0)
    .max(INT4_MAX)
    .nullable()
    .optional()
    .describe('Total rated amperage at the inlet.'),
  voltageType: PduVoltageTypeInputSchema.nullable().optional().describe('Nominal voltage class (e.g. 120V, 208V).'),
  powerStatus: PduPowerStatusSchema.nullable().optional().describe('Observed power state.'),
  switchable: z
    .boolean()
    .nullable()
    .optional()
    .describe('Whether the PDU has a web UI that manages its outlets; null clears it to unknown.'),
});
export type UpdatePduRequest = z.infer<typeof UpdatePduRequestSchema>;

export const PdusQuerySchema = PaginationQuerySchema.merge(DeviceListFiltersSchema).extend({
  decommissioned: BooleanQueryParamSchema.optional().describe(
    'When true, list decommissioned (soft-deleted) PDUs instead.',
  ),
});
export type PdusQuery = z.infer<typeof PdusQuerySchema>;

export const PduListResponseSchema = createPaginatedResponseSchema(PduSchema);
export type PduListResponse = z.infer<typeof PduListResponseSchema>;

export const PduInletUtilizationSchema = z.object({
  powerPort: PowerPortSummarySchema.describe('Inlet power port of the PDU'),
  feedSide: DcimFeedSideSchema.nullable().describe('Feed side parsed from the inlet label; null when unlabeled'),
  outletsFed: z.number().int().describe('Outlets this inlet feeds'),
  allocatedW: z.number().int().describe('Sum of allocated draw on the power ports cabled to those outlets, in watts'),
  maximumW: z.number().int().nullable().describe('Maximum draw of the inlet in watts; null when unknown'),
  availableW: z
    .number()
    .int()
    .nullable()
    .describe('Maximum minus allocated, in watts; null when the maximum is unknown'),
  utilizationPct: z
    .number()
    .nullable()
    .describe('Allocated as a percentage of maximum; null when the maximum is unknown'),
});
export type PduInletUtilization = z.infer<typeof PduInletUtilizationSchema>;

export const PduPowerUtilizationResponseSchema = z.object({
  data: z.array(PduInletUtilizationSchema).describe('One row per inlet power port, by name'),
  unattributedOutlets: z.number().int().describe('Outlets with no power port recorded as feeding them'),
});
export type PduPowerUtilizationResponse = z.infer<typeof PduPowerUtilizationResponseSchema>;
