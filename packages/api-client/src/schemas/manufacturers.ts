import { z } from 'zod';
import { PaginationQuerySchema, createPaginatedResponseSchema } from './pagination';
import { SlugSchema } from './slug';

export const ManufacturerSchema = z.object({
  id: z.string().uuid().describe('Manufacturer UUID'),
  name: z.string().describe('Manufacturer name, e.g. Dell'),
  slug: z.string().nullable().describe('URL-safe slug derived from the name unless set explicitly'),
  description: z.string().nullable().describe('Manufacturer description'),
  deviceModelCount: z.number().int().nonnegative().describe('Device models made by this manufacturer'),
  createdAt: z.coerce.date().describe('Creation timestamp'),
  updatedAt: z.coerce.date().describe('Last update timestamp'),
});
export type Manufacturer = z.infer<typeof ManufacturerSchema>;

export const CreateManufacturerRequestSchema = z.object({
  name: z.string().trim().min(1).describe('Manufacturer name'),
  slug: SlugSchema.nullable().optional().describe('URL-safe slug; derived from the name when omitted'),
  description: z.string().trim().nullable().optional().describe('Manufacturer description'),
});
export type CreateManufacturerRequest = z.infer<typeof CreateManufacturerRequestSchema>;

export const UpdateManufacturerRequestSchema = z.object({
  name: z.string().trim().min(1).optional().describe('Manufacturer name'),
  slug: SlugSchema.nullable()
    .optional()
    .describe('URL-safe slug; re-derived from a new name when omitted, null clears it'),
  description: z.string().trim().nullable().optional().describe('Manufacturer description'),
});
export type UpdateManufacturerRequest = z.infer<typeof UpdateManufacturerRequestSchema>;

// The hub route only: the admin API and hydra-infra reuse the plain schema, whose edit forms send {} on a no-change save.
export const HubUpdateManufacturerRequestSchema = UpdateManufacturerRequestSchema.refine(
  (body) => Object.values(body).some((value) => value !== undefined),
  { message: 'At least one field is required' },
);

export const ManufacturerListQuerySchema = PaginationQuerySchema;
export type ManufacturerListQuery = z.infer<typeof ManufacturerListQuerySchema>;

export const ManufacturerListResponseSchema = createPaginatedResponseSchema(ManufacturerSchema);
export type ManufacturerListResponse = z.infer<typeof ManufacturerListResponseSchema>;
