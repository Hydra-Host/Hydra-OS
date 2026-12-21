import { CircuitStatus, CircuitTerminationSide } from '@repo/database/enums';
import { z } from 'zod';
import { connectionFields } from './dcim';
import { PaginationQuerySchema, createPaginatedResponseSchema } from './pagination';
import { zodEnumFromPrisma } from './prisma-enum';
import { SlugSchema } from './slug';
import {
  CircuitSummarySchema,
  CircuitTypeSummarySchema,
  OrganizationSummarySchema,
  ProviderNetworkSummarySchema,
  ProviderSummarySchema,
  RegionSummarySchema,
  TagSummarySchema,
  ZoneSummarySchema,
} from './summaries';
import { TagIdFilterSchema } from './tags';

export const CircuitStatusSchema = zodEnumFromPrisma(CircuitStatus);
export type { CircuitStatus };

export const CircuitTerminationSideSchema = zodEnumFromPrisma(CircuitTerminationSide);
export type { CircuitTerminationSide };

const CIRCUIT_CATALOG_NAME_MAX = 100;
export const CIRCUIT_CATALOG_NAME_MESSAGE = `Name must be ${CIRCUIT_CATALOG_NAME_MAX} characters or fewer`;

/** Provider and circuit type name rule, shared by the hub and admin request schemas and their forms. */
export const CircuitCatalogNameSchema = z
  .string()
  .trim()
  .min(1, 'Name is required')
  .max(CIRCUIT_CATALOG_NAME_MAX, CIRCUIT_CATALOG_NAME_MESSAGE);

export const ProviderSchema = z.object({
  id: z.string().uuid().describe('Provider UUID'),
  name: z.string().describe('Provider name'),
  slug: z.string().describe('Provider slug'),
  description: z.string().nullable().describe('Provider description'),
  comments: z.string().nullable().describe('Provider comments'),
  circuitCount: z
    .number()
    .int()
    .nonnegative()
    .describe("Circuits from this provider visible to the caller's organization"),
  networkCount: z.number().int().nonnegative().describe('Provider networks under this provider'),
  createdAt: z.coerce.date().describe('Creation timestamp'),
  updatedAt: z.coerce.date().describe('Last update timestamp'),
});
export type Provider = z.infer<typeof ProviderSchema>;

export const CreateProviderRequestSchema = z.object({
  name: CircuitCatalogNameSchema.describe('Provider name'),
  slug: SlugSchema,
  description: z.string().trim().optional().describe('Provider description'),
  comments: z.string().trim().optional().describe('Provider comments'),
});
export type CreateProviderRequest = z.infer<typeof CreateProviderRequestSchema>;

export const UpdateProviderRequestSchema = z.object({
  name: CircuitCatalogNameSchema.optional().describe('Provider name'),
  slug: z.string().trim().min(1).optional().describe('Provider slug'),
  description: z.string().trim().nullable().optional().describe('Provider description'),
  comments: z.string().trim().nullable().optional().describe('Provider comments'),
});
export type UpdateProviderRequest = z.infer<typeof UpdateProviderRequestSchema>;

export const ProviderListQuerySchema = PaginationQuerySchema;
export type ProviderListQuery = z.infer<typeof ProviderListQuerySchema>;
export const ProviderListResponseSchema = createPaginatedResponseSchema(ProviderSchema);
export type ProviderListResponse = z.infer<typeof ProviderListResponseSchema>;

export const ProviderNetworkSchema = z.object({
  id: z.string().uuid().describe('Provider network UUID'),
  name: z.string().describe('Provider network name'),
  description: z.string().nullable().describe('Provider network description'),
  comments: z.string().nullable().describe('Provider network comments'),
  providerId: z.string().uuid().describe('Parent provider UUID'),
  provider: ProviderSummarySchema.describe('Provider operating the network'),
  circuitCount: z
    .number()
    .int()
    .nonnegative()
    .describe("Circuits visible to the caller's organization with a termination on this network"),
  createdAt: z.coerce.date().describe('Creation timestamp'),
  updatedAt: z.coerce.date().describe('Last update timestamp'),
});
export type ProviderNetwork = z.infer<typeof ProviderNetworkSchema>;

export const CreateProviderNetworkRequestSchema = z.object({
  name: z.string().min(1).describe('Provider network name'),
  description: z.string().trim().optional().describe('Provider network description'),
  comments: z.string().trim().optional().describe('Provider network comments'),
  providerId: z.string().uuid().describe('Parent provider UUID'),
});
export type CreateProviderNetworkRequest = z.infer<typeof CreateProviderNetworkRequestSchema>;

export const UpdateProviderNetworkRequestSchema = z.object({
  name: z.string().min(1).optional().describe('Provider network name'),
  description: z.string().trim().nullable().optional().describe('Provider network description'),
  comments: z.string().trim().nullable().optional().describe('Provider network comments'),
  providerId: z.string().uuid().optional().describe('Parent provider UUID'),
});
export type UpdateProviderNetworkRequest = z.infer<typeof UpdateProviderNetworkRequestSchema>;

export const ProviderNetworkListQuerySchema = PaginationQuerySchema.extend({
  providerId: z.string().uuid().optional().describe('Filter by provider UUID'),
});
export type ProviderNetworkListQuery = z.infer<typeof ProviderNetworkListQuerySchema>;
export const ProviderNetworkListResponseSchema = createPaginatedResponseSchema(ProviderNetworkSchema);
export type ProviderNetworkListResponse = z.infer<typeof ProviderNetworkListResponseSchema>;

export const CircuitTypeSchema = z.object({
  id: z.string().uuid().describe('Circuit type UUID'),
  name: z.string().describe('Circuit type name'),
  slug: z.string().describe('Circuit type slug'),
  color: z.string().nullable().describe('Circuit type display color (hex or named)'),
  description: z.string().nullable().describe('Circuit type description'),
  circuitCount: z.number().int().nonnegative().describe("Circuits of this type visible to the caller's organization"),
  createdAt: z.coerce.date().describe('Creation timestamp'),
  updatedAt: z.coerce.date().describe('Last update timestamp'),
});
export type CircuitType = z.infer<typeof CircuitTypeSchema>;

export const CreateCircuitTypeRequestSchema = z.object({
  name: CircuitCatalogNameSchema.describe('Circuit type name'),
  slug: SlugSchema,
  color: z.string().trim().optional().describe('Circuit type display color (hex or named)'),
  description: z.string().trim().optional().describe('Circuit type description'),
});
export type CreateCircuitTypeRequest = z.infer<typeof CreateCircuitTypeRequestSchema>;

export const UpdateCircuitTypeRequestSchema = z.object({
  name: CircuitCatalogNameSchema.optional().describe('Circuit type name'),
  slug: z.string().trim().min(1).optional().describe('Circuit type slug'),
  color: z.string().trim().nullable().optional().describe('Circuit type display color (hex or named)'),
  description: z.string().trim().nullable().optional().describe('Circuit type description'),
});
export type UpdateCircuitTypeRequest = z.infer<typeof UpdateCircuitTypeRequestSchema>;

export const CircuitTypeListQuerySchema = PaginationQuerySchema;
export type CircuitTypeListQuery = z.infer<typeof CircuitTypeListQuerySchema>;
export const CircuitTypeListResponseSchema = createPaginatedResponseSchema(CircuitTypeSchema);
export type CircuitTypeListResponse = z.infer<typeof CircuitTypeListResponseSchema>;

const endsInOnePlace = (body: { zoneId?: string | null; providerNetworkId?: string | null }) =>
  !(body.zoneId && body.providerNetworkId);
const endsInOnePlaceIssue = {
  message: 'A termination ends in a zone or on a provider network, not both',
  path: ['providerNetworkId'],
};

const CircuitTerminationFieldsSchema = z.object({
  id: z.string().uuid().describe('Circuit termination UUID'),
  termSide: CircuitTerminationSideSchema.describe('Termination side (A or Z)'),
  portSpeed: z.number().int().nullable().describe('Port speed in Kbps'),
  upstreamSpeed: z.number().int().nullable().describe('Upstream speed in Kbps'),
  xconnectId: z.string().nullable().describe('Cross-connect identifier'),
  description: z.string().nullable().describe('Circuit termination description'),
  circuitId: z.string().uuid().describe('Parent circuit UUID'),
  zoneId: z.string().uuid().nullable().describe('Zone the side terminates in; null when it ends off-site'),
  zone: ZoneSummarySchema.extend({
    region: RegionSummarySchema.nullable().describe('Region the zone belongs to'),
  })
    .nullable()
    .describe('Zone the side terminates in'),
  providerNetworkId: z
    .string()
    .uuid()
    .nullable()
    .describe('Provider network the side terminates on; null when it ends in a zone'),
  providerNetwork: ProviderNetworkSummarySchema.nullable().describe('Provider network the side terminates on'),
  ...connectionFields,
  createdAt: z.coerce.date().describe('Creation timestamp'),
  updatedAt: z.coerce.date().describe('Last update timestamp'),
});

export const CircuitTerminationSchema = CircuitTerminationFieldsSchema.refine(endsInOnePlace, endsInOnePlaceIssue);
export type CircuitTermination = z.infer<typeof CircuitTerminationSchema>;

export const CircuitTerminationWithCircuitSchema = CircuitTerminationFieldsSchema.extend({
  circuit: CircuitSummarySchema.extend({
    provider: ProviderSummarySchema.describe('Provider supplying the circuit'),
  }).describe('Circuit this termination belongs to'),
}).refine(endsInOnePlace, endsInOnePlaceIssue);
export type CircuitTerminationWithCircuit = z.infer<typeof CircuitTerminationWithCircuitSchema>;

export const CircuitTerminationListQuerySchema = PaginationQuerySchema;
export type CircuitTerminationListQuery = z.infer<typeof CircuitTerminationListQuerySchema>;
export const CircuitTerminationListResponseSchema = createPaginatedResponseSchema(CircuitTerminationWithCircuitSchema);
export type CircuitTerminationListResponse = z.infer<typeof CircuitTerminationListResponseSchema>;

export const CircuitSchema = z.object({
  id: z.string().uuid().describe('Circuit UUID'),
  cid: z.string().describe('Circuit ID (unique circuit identifier)'),
  status: CircuitStatusSchema.describe('Circuit operational status'),
  installDate: z.coerce.date().nullable().describe('Circuit installation date'),
  terminationDate: z.coerce.date().nullable().describe('Circuit termination date'),
  commitRate: z.number().int().nullable().describe('Committed information rate in Kbps'),
  description: z.string().nullable().describe('Circuit description'),
  comments: z.string().nullable().describe('Circuit comments'),
  providerId: z.string().uuid().describe('Provider UUID'),
  provider: ProviderSummarySchema.describe('Provider supplying the circuit'),
  circuitTypeId: z.string().uuid().describe('Circuit type UUID'),
  circuitType: CircuitTypeSummarySchema.extend({
    color: z.string().nullable().describe('Circuit type display color (hex or named)'),
  }).describe('Circuit type classification'),
  organizationId: z.string().uuid().nullable().describe('Owning organization UUID'),
  organization: OrganizationSummarySchema.nullable().describe('Owning organization'),
  terminations: z.array(CircuitTerminationSchema).describe('A and Z terminations, ordered by side'),
  bgpSessionCount: z
    .number()
    .int()
    .nonnegative()
    .describe("BGP sessions on this circuit visible to the caller's organization"),
  tags: z.array(TagSummarySchema).describe('Tags assigned to this circuit, ordered by name'),
  createdAt: z.coerce.date().describe('Creation timestamp'),
  updatedAt: z.coerce.date().describe('Last update timestamp'),
});
export type Circuit = z.infer<typeof CircuitSchema>;

export const CreateCircuitRequestSchema = z.object({
  cid: z.string().min(1).describe('Circuit ID (unique circuit identifier)'),
  status: CircuitStatusSchema.optional().describe('Circuit operational status'),
  installDate: z.coerce.date().nullable().optional().describe('Circuit installation date'),
  terminationDate: z.coerce.date().nullable().optional().describe('Circuit termination date'),
  commitRate: z.number().int().nullable().optional().describe('Committed information rate in Kbps'),
  description: z.string().trim().nullable().optional().describe('Circuit description'),
  comments: z.string().trim().nullable().optional().describe('Circuit comments'),
  providerId: z.string().uuid().describe('Provider UUID'),
  circuitTypeId: z.string().uuid().describe('Circuit type UUID'),
  organizationId: z.string().uuid().nullable().optional().describe('Owning organization UUID'),
});
export type CreateCircuitRequest = z.infer<typeof CreateCircuitRequestSchema>;

export const UpdateCircuitRequestSchema = z.object({
  cid: z.string().min(1).optional().describe('Circuit ID (unique circuit identifier)'),
  status: CircuitStatusSchema.optional().describe('Circuit operational status'),
  installDate: z.coerce.date().nullable().optional().describe('Circuit installation date'),
  terminationDate: z.coerce.date().nullable().optional().describe('Circuit termination date'),
  commitRate: z.number().int().nullable().optional().describe('Committed information rate in Kbps'),
  description: z.string().trim().nullable().optional().describe('Circuit description'),
  comments: z.string().trim().nullable().optional().describe('Circuit comments'),
  providerId: z.string().uuid().optional().describe('Provider UUID'),
  circuitTypeId: z.string().uuid().optional().describe('Circuit type UUID'),
  organizationId: z.string().uuid().nullable().optional().describe('Owning organization UUID'),
});
export type UpdateCircuitRequest = z.infer<typeof UpdateCircuitRequestSchema>;

export const CircuitListQuerySchema = PaginationQuerySchema.extend({
  providerId: z.string().uuid().optional().describe('Filter by provider UUID'),
  circuitTypeId: z.string().uuid().optional().describe('Filter by circuit type UUID'),
  status: CircuitStatusSchema.optional().describe('Filter by circuit status'),
  zoneId: z.string().uuid().optional().describe('Filter by zone UUID on either termination side'),
  providerNetworkId: z
    .string()
    .uuid()
    .optional()
    .describe('Filter to circuits with a termination on this provider network'),
  tagId: TagIdFilterSchema,
});
export type CircuitListQuery = z.infer<typeof CircuitListQuerySchema>;
export const CircuitListResponseSchema = createPaginatedResponseSchema(CircuitSchema);
export type CircuitListResponse = z.infer<typeof CircuitListResponseSchema>;

const TerminationFieldsSchema = z.object({
  portSpeed: z.number().int().positive().nullable().optional().describe('Port speed in Kbps'),
  upstreamSpeed: z.number().int().positive().nullable().optional().describe('Upstream speed in Kbps'),
  xconnectId: z.string().trim().nullable().optional().describe('Cross-connect identifier'),
  description: z.string().trim().nullable().optional().describe('Circuit termination description'),
  zoneId: z.string().uuid().nullable().optional().describe('Zone the side terminates in'),
  providerNetworkId: z.string().uuid().nullable().optional().describe('Provider network the side terminates on'),
});

export const CreateCircuitTerminationRequestSchema = TerminationFieldsSchema.extend({
  termSide: CircuitTerminationSideSchema.describe('Termination side (A or Z)'),
}).refine(endsInOnePlace, endsInOnePlaceIssue);
export type CreateCircuitTerminationRequest = z.infer<typeof CreateCircuitTerminationRequestSchema>;

export const UpdateCircuitTerminationRequestSchema = TerminationFieldsSchema.refine(
  endsInOnePlace,
  endsInOnePlaceIssue,
);
export type UpdateCircuitTerminationRequest = z.infer<typeof UpdateCircuitTerminationRequestSchema>;
