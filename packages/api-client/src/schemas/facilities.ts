import { z } from 'zod';
import { isHttpUrl } from './common';
import { SupportContactSchema } from './contacts';
import { PaginationQuerySchema, createPaginatedResponseSchema } from './pagination';
import { FacilitySummarySchema } from './summaries';

export const FacilitySchema = z.object({
  id: z.string().uuid().describe('Facility UUID'),
  name: z.string().describe('Facility name — the operator umbrella hosting one or more colocations'),
  operator: z.string().nullable().describe('Legal or operating entity running the site, when it differs from the name'),
  website: z.string().nullable().describe('Operator website URL'),
  notes: z.string().nullable().describe('Free-form notes'),
  colocationCount: z.number().int().nonnegative().describe('Live colocations in this facility'),
  contactCount: z.number().int().nonnegative().describe('Support contacts recorded for this facility'),
  createdAt: z.coerce.date().describe('Creation timestamp'),
  updatedAt: z.coerce.date().describe('Last update timestamp'),
});
export type Facility = z.infer<typeof FacilitySchema>;

export const FacilityDetailSchema = FacilitySchema.extend({
  contacts: z.array(SupportContactSchema).describe('Support contacts for this facility, ordered by name'),
});
export type FacilityDetail = z.infer<typeof FacilityDetailSchema>;

export const CreateFacilityRequestSchema = z.object({
  name: z.string().trim().min(1).describe('Facility name'),
  operator: z.string().trim().nullable().optional().describe('Operating entity, when it differs from the name'),
  website: z
    .string()
    .trim()
    .url()
    .refine(isHttpUrl, { message: 'Website must use the http or https scheme' })
    .nullable()
    .optional()
    .describe('Operator website URL'),
  notes: z.string().trim().nullable().optional().describe('Free-form notes'),
});
export type CreateFacilityRequest = z.infer<typeof CreateFacilityRequestSchema>;

export const UpdateFacilityRequestSchema = CreateFacilityRequestSchema.partial();
export type UpdateFacilityRequest = z.infer<typeof UpdateFacilityRequestSchema>;

export const FacilityListQuerySchema = PaginationQuerySchema;
export type FacilityListQuery = z.infer<typeof FacilityListQuerySchema>;

export const FacilityListResponseSchema = createPaginatedResponseSchema(FacilitySchema);
export type FacilityListResponse = z.infer<typeof FacilityListResponseSchema>;

export const ColocationSchema = z.object({
  id: z.string().uuid().describe('Colocation UUID'),
  name: z.string().describe('Colocation name — a building or space inside the facility'),
  notes: z.string().nullable().describe('Free-form notes'),
  facility: FacilitySummarySchema.describe('Facility this colocation belongs to'),
  zoneCount: z
    .number()
    .int()
    .nonnegative()
    .describe("Live zones attached to this colocation, visible to the caller's organization"),
  contactCount: z.number().int().nonnegative().describe('Support contacts recorded for this colocation'),
  createdAt: z.coerce.date().describe('Creation timestamp'),
  updatedAt: z.coerce.date().describe('Last update timestamp'),
});
export type Colocation = z.infer<typeof ColocationSchema>;

export const ColocationDetailSchema = ColocationSchema.extend({
  contacts: z.array(SupportContactSchema).describe('Support contacts for this colocation, ordered by name'),
});
export type ColocationDetail = z.infer<typeof ColocationDetailSchema>;

export const CreateColocationRequestSchema = z.object({
  name: z.string().trim().min(1).describe('Colocation name'),
  notes: z.string().trim().nullable().optional().describe('Free-form notes'),
});
export type CreateColocationRequest = z.infer<typeof CreateColocationRequestSchema>;

export const UpdateColocationRequestSchema = CreateColocationRequestSchema.partial();
export type UpdateColocationRequest = z.infer<typeof UpdateColocationRequestSchema>;

export const ColocationListQuerySchema = PaginationQuerySchema;
export type ColocationListQuery = z.infer<typeof ColocationListQuerySchema>;

export const ColocationListResponseSchema = createPaginatedResponseSchema(ColocationSchema);
export type ColocationListResponse = z.infer<typeof ColocationListResponseSchema>;

export const ColocationZoneSchema = z.object({
  id: z.string().uuid().describe('Zone UUID'),
  name: z.string().describe('Zone display name'),
  deviceCount: z.number().int().nonnegative().describe('Live devices in the zone'),
  rackCount: z.number().int().nonnegative().describe('Racks in the zone'),
  createdAt: z.coerce.date().describe('Zone creation timestamp'),
});
export type ColocationZone = z.infer<typeof ColocationZoneSchema>;

export const ColocationZoneListQuerySchema = PaginationQuerySchema;
export type ColocationZoneListQuery = z.infer<typeof ColocationZoneListQuerySchema>;

export const ColocationZoneListResponseSchema = createPaginatedResponseSchema(ColocationZoneSchema);
export type ColocationZoneListResponse = z.infer<typeof ColocationZoneListResponseSchema>;

export const AttachColocationZoneRequestSchema = z.object({
  zoneId: z.string().uuid().describe('Zone to attach to this colocation'),
  confirmMove: z
    .boolean()
    .optional()
    .describe('Set to move a zone that is already attached to another colocation; omitted, such a request returns 409'),
});
export type AttachColocationZoneRequest = z.infer<typeof AttachColocationZoneRequestSchema>;

export const ColocationZoneAttachConflictSchema = z.object({
  message: z.string().describe('Human-readable conflict summary'),
  colocationId: z.string().uuid().describe('Colocation the zone is currently attached to'),
  colocationName: z.string().describe('Name of the current colocation'),
  facility: FacilitySummarySchema.nullable().describe('Facility of the current colocation, null when it was deleted'),
});
export type ColocationZoneAttachConflict = z.infer<typeof ColocationZoneAttachConflictSchema>;
