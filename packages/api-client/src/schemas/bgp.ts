import { BgpSessionStatus } from '@repo/database/enums';
import { prefixListRuleViolation, type PrefixListRuleSemantics } from '@repo/utils';
import { z } from 'zod';
import { PaginationQuerySchema, createPaginatedResponseSchema } from './pagination';
import { zodEnumFromPrisma } from './prisma-enum';
import {
  AsnSummarySchema,
  BgpPeerGroupSummarySchema,
  CircuitSummarySchema,
  DeviceRoleSummarySchema,
  IpAddressSummarySchema,
  OrganizationSummarySchema,
  PrefixListSummarySchema,
} from './summaries';

export const BgpSessionStatusSchema = zodEnumFromPrisma(BgpSessionStatus);
export type { BgpSessionStatus };

export const BgpPeerGroupSchema = z.object({
  id: z.string().uuid().describe('BGP peer group UUID'),
  name: z.string().describe('Peer group name'),
  description: z.string().nullable().describe('Peer group description'),
  organizationId: z.string().uuid().nullable().describe('Owning organization UUID'),
  organization: OrganizationSummarySchema.nullable().describe('Owning organization, or null for a global group'),
  sessionCount: z.number().int().nonnegative().describe('Number of BGP sessions in this peer group'),
  createdAt: z.coerce.date().describe('Creation timestamp'),
  updatedAt: z.coerce.date().describe('Last update timestamp'),
});
export type BgpPeerGroup = z.infer<typeof BgpPeerGroupSchema>;

const BgpPeerGroupNameSchema = z
  .string()
  .trim()
  .min(1, 'Peer group name is required')
  .max(100, 'Peer group name must be at most 100 characters');

export const CreateBgpPeerGroupRequestSchema = z.object({
  name: BgpPeerGroupNameSchema.describe('Peer group name, 1–100 characters once surrounding whitespace is trimmed'),
  description: z.string().trim().nullable().optional().describe('Peer group description'),
  organizationId: z.string().uuid().nullable().optional().describe('Owning organization UUID'),
});
export type CreateBgpPeerGroupRequest = z.infer<typeof CreateBgpPeerGroupRequestSchema>;

export const UpdateBgpPeerGroupRequestSchema = z.object({
  name: BgpPeerGroupNameSchema.optional().describe(
    'Peer group name, 1–100 characters once surrounding whitespace is trimmed',
  ),
  description: z.string().trim().nullable().optional().describe('Peer group description'),
  organizationId: z.string().uuid().nullable().optional().describe('Owning organization UUID'),
});
export type UpdateBgpPeerGroupRequest = z.infer<typeof UpdateBgpPeerGroupRequestSchema>;

export const BgpPeerGroupListQuerySchema = PaginationQuerySchema;
export type BgpPeerGroupListQuery = z.infer<typeof BgpPeerGroupListQuerySchema>;
export const BgpPeerGroupListResponseSchema = createPaginatedResponseSchema(BgpPeerGroupSchema);
export type BgpPeerGroupListResponse = z.infer<typeof BgpPeerGroupListResponseSchema>;

export const PrefixListFamilyValues = ['ipv4', 'ipv6'] as const;

// Lowercased before the enum so `IPv4` from older clients still parses; both families write to one DB column.
export const PrefixListFamilySchema = z.string().trim().toLowerCase().pipe(z.enum(PrefixListFamilyValues));
export type PrefixListFamily = z.infer<typeof PrefixListFamilySchema>;

export const PrefixListRuleActionSchema = z
  .enum(['permit', 'deny'])
  .describe('Whether the rule permits or denies matching routes');
export type PrefixListRuleAction = z.infer<typeof PrefixListRuleActionSchema>;

export const PrefixListRuleInputFields = {
  action: PrefixListRuleActionSchema,
  sequence: z.number().int().nonnegative().describe('Non-negative sequence number determining evaluation order'),
  prefix: z
    .string()
    .trim()
    .min(1)
    .nullable()
    .optional()
    .describe('CIDR prefix matched by this rule, or null for any prefix'),
  ge: z
    .number()
    .int()
    .min(0)
    .max(128)
    .nullable()
    .optional()
    .describe('Minimum matched prefix length from 0 through 128, or null when unset'),
  le: z
    .number()
    .int()
    .min(0)
    .max(128)
    .nullable()
    .optional()
    .describe('Maximum matched prefix length from 0 through 128, or null when unset'),
};

// Family-agnostic here; the record re-checks against the parent list's family.
export function prefixListRuleRefinement(input: PrefixListRuleSemantics, context: z.RefinementCtx): void {
  const violation = prefixListRuleViolation(input, null);
  if (violation) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: [violation.field], message: violation.message });
  }
}

// A partial update only knows its own fields; the record validates the merged rule against the stored prefix.
export function prefixListRuleUpdateRefinement(input: PrefixListRuleSemantics, context: z.RefinementCtx): void {
  const { ge = null, le = null } = input;
  if (ge !== null && le !== null && ge > le) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['le'], message: 'ge must be less than or equal to le' });
  }
}

export const PrefixListRuleSchema = z.object({
  id: z.string().uuid().describe('Prefix list rule UUID'),
  action: PrefixListRuleActionSchema,
  prefix: z.string().nullable().describe('CIDR prefix matched by this rule, or null for any prefix'),
  ge: z.number().int().nullable().describe('Minimum matched prefix length, or null when unset'),
  le: z.number().int().nullable().describe('Maximum matched prefix length, or null when unset'),
  sequence: z.number().int().nonnegative().describe('Sequence number determining evaluation order'),
  prefixListId: z.string().uuid().describe('Parent prefix list UUID'),
  createdAt: z.coerce.date().describe('Creation timestamp'),
  updatedAt: z.coerce.date().describe('Last update timestamp'),
});
export type PrefixListRule = z.infer<typeof PrefixListRuleSchema>;

export const PrefixListRuleWithListSchema = PrefixListRuleSchema.extend({
  prefixList: PrefixListSummarySchema.describe('Prefix list this rule belongs to'),
});
export type PrefixListRuleWithList = z.infer<typeof PrefixListRuleWithListSchema>;

export const PrefixListRuleListQuerySchema = PaginationQuerySchema;
export type PrefixListRuleListQuery = z.infer<typeof PrefixListRuleListQuerySchema>;
export const PrefixListRuleListResponseSchema = createPaginatedResponseSchema(PrefixListRuleWithListSchema);
export type PrefixListRuleListResponse = z.infer<typeof PrefixListRuleListResponseSchema>;

export const CreatePrefixListRuleRequestSchema = z
  .object({
    ...PrefixListRuleInputFields,
    prefixListId: z.string().uuid().describe('Parent prefix list UUID'),
  })
  .superRefine(prefixListRuleRefinement);
export type CreatePrefixListRuleRequest = z.infer<typeof CreatePrefixListRuleRequestSchema>;

export const UpdatePrefixListRuleRequestSchema = z
  .object({
    action: PrefixListRuleInputFields.action.optional(),
    sequence: PrefixListRuleInputFields.sequence.optional(),
    prefix: PrefixListRuleInputFields.prefix,
    ge: PrefixListRuleInputFields.ge,
    le: PrefixListRuleInputFields.le,
  })
  .superRefine(prefixListRuleUpdateRefinement);
export type UpdatePrefixListRuleRequest = z.infer<typeof UpdatePrefixListRuleRequestSchema>;

const PrefixListFields = {
  id: z.string().uuid().describe('Prefix list UUID'),
  name: z.string().describe('Prefix list name'),
  description: z.string().nullable().describe('Prefix list description'),
  family: PrefixListFamilySchema.nullable().describe('Address family (ipv4 or ipv6), or null when unclassified'),
  organizationId: z.string().uuid().nullable().describe('Owning organization UUID'),
  organization: OrganizationSummarySchema.nullable().describe('Owning organization, or null for a global list'),
  sessionCount: z
    .number()
    .int()
    .nonnegative()
    .describe('Number of distinct BGP sessions using this list inbound or outbound'),
  createdAt: z.coerce.date().describe('Creation timestamp'),
  updatedAt: z.coerce.date().describe('Last update timestamp'),
};

export const PrefixListListItemSchema = z.object({
  ...PrefixListFields,
  ruleCount: z.number().int().nonnegative().describe('Number of rules in this list'),
});
export type PrefixListListItem = z.infer<typeof PrefixListListItemSchema>;

export const PrefixListSchema = z.object({
  ...PrefixListFields,
  rules: z.array(PrefixListRuleSchema).describe('Rules of this list, ordered by sequence'),
});
export type PrefixList = z.infer<typeof PrefixListSchema>;

export const CreatePrefixListRequestSchema = z.object({
  name: z.string().min(1).describe('Prefix list name'),
  description: z.string().trim().nullable().optional().describe('Prefix list description'),
  family: PrefixListFamilySchema.nullable().optional().describe('Address family (ipv4 or ipv6)'),
  organizationId: z.string().uuid().nullable().optional().describe('Owning organization UUID'),
});
export type CreatePrefixListRequest = z.infer<typeof CreatePrefixListRequestSchema>;

export const UpdatePrefixListRequestSchema = z.object({
  name: z.string().min(1).optional().describe('Prefix list name'),
  description: z.string().trim().nullable().optional().describe('Prefix list description'),
  family: PrefixListFamilySchema.nullable().optional().describe('Address family (ipv4 or ipv6)'),
  organizationId: z.string().uuid().nullable().optional().describe('Owning organization UUID'),
});
export type UpdatePrefixListRequest = z.infer<typeof UpdatePrefixListRequestSchema>;

export const PrefixListListQuerySchema = PaginationQuerySchema.extend({
  family: PrefixListFamilySchema.optional().describe('Filter by address family (ipv4 or ipv6)'),
});
export type PrefixListListQuery = z.infer<typeof PrefixListListQuerySchema>;
export const PrefixListListResponseSchema = createPaginatedResponseSchema(PrefixListListItemSchema);
export type PrefixListListResponse = z.infer<typeof PrefixListListResponseSchema>;

export const BgpSessionSchema = z.object({
  id: z.string().uuid().describe('BGP session UUID'),
  name: z.string().describe('BGP session name'),
  status: BgpSessionStatusSchema.describe('BGP session operational status'),
  description: z.string().nullable().describe('BGP session description'),
  deviceId: z.string().uuid().nullable().describe('Associated device UUID'),
  localAsnId: z.string().uuid().nullable().describe('Local ASN UUID'),
  remoteAsnId: z.string().uuid().nullable().describe('Remote ASN UUID'),
  localAddressId: z.string().uuid().nullable().describe('Local IP address UUID'),
  remoteAddressId: z.string().uuid().nullable().describe('Remote IP address UUID'),
  peerGroupId: z.string().uuid().nullable().describe('BGP peer group UUID'),
  prefixListInId: z.string().uuid().nullable().describe('Inbound prefix list UUID'),
  prefixListOutId: z.string().uuid().nullable().describe('Outbound prefix list UUID'),
  circuitId: z.string().uuid().nullable().describe('UUID of the circuit carrying the session'),
  organizationId: z.string().uuid().nullable().describe('Owning organization UUID'),
  device: DeviceRoleSummarySchema.nullable().describe('Device the session runs on, or null when unassigned'),
  localAsn: AsnSummarySchema.nullable().describe('Local ASN, or null when unset'),
  remoteAsn: AsnSummarySchema.nullable().describe('Remote ASN, or null when unset'),
  localAddress: IpAddressSummarySchema.nullable().describe('Local IP address, or null when unset'),
  remoteAddress: IpAddressSummarySchema.nullable().describe('Remote IP address, or null when unset'),
  peerGroup: BgpPeerGroupSummarySchema.nullable().describe('Peer group, or null when not grouped'),
  prefixListIn: PrefixListSummarySchema.nullable().describe('Inbound prefix list, or null when unfiltered'),
  prefixListOut: PrefixListSummarySchema.nullable().describe('Outbound prefix list, or null when unfiltered'),
  circuit: CircuitSummarySchema.nullable().describe('Transit circuit carrying the session, or null when unlinked'),
  organization: OrganizationSummarySchema.nullable().describe('Owning organization, or null for a global session'),
  createdAt: z.coerce.date().describe('Creation timestamp'),
  updatedAt: z.coerce.date().describe('Last update timestamp'),
});
export type BgpSession = z.infer<typeof BgpSessionSchema>;

export const CreateBgpSessionRequestSchema = z.object({
  name: z.string().min(1).describe('BGP session name'),
  status: BgpSessionStatusSchema.optional().describe('BGP session operational status'),
  description: z.string().trim().nullable().optional().describe('BGP session description'),
  deviceId: z.string().uuid().nullable().optional().describe('Associated device UUID'),
  localAsnId: z.string().uuid().nullable().optional().describe('Local ASN UUID'),
  remoteAsnId: z.string().uuid().nullable().optional().describe('Remote ASN UUID'),
  localAddressId: z.string().uuid().nullable().optional().describe('Local IP address UUID'),
  remoteAddressId: z.string().uuid().nullable().optional().describe('Remote IP address UUID'),
  peerGroupId: z.string().uuid().nullable().optional().describe('BGP peer group UUID'),
  prefixListInId: z.string().uuid().nullable().optional().describe('Inbound prefix list UUID'),
  prefixListOutId: z.string().uuid().nullable().optional().describe('Outbound prefix list UUID'),
  circuitId: z.string().uuid().nullable().optional().describe('UUID of the circuit carrying the session'),
  organizationId: z.string().uuid().nullable().optional().describe('Owning organization UUID'),
});
export type CreateBgpSessionRequest = z.infer<typeof CreateBgpSessionRequestSchema>;

export const UpdateBgpSessionRequestSchema = z.object({
  name: z.string().min(1).optional().describe('BGP session name'),
  status: BgpSessionStatusSchema.optional().describe('BGP session operational status'),
  description: z.string().trim().nullable().optional().describe('BGP session description'),
  deviceId: z.string().uuid().nullable().optional().describe('Associated device UUID'),
  localAsnId: z.string().uuid().nullable().optional().describe('Local ASN UUID'),
  remoteAsnId: z.string().uuid().nullable().optional().describe('Remote ASN UUID'),
  localAddressId: z.string().uuid().nullable().optional().describe('Local IP address UUID'),
  remoteAddressId: z.string().uuid().nullable().optional().describe('Remote IP address UUID'),
  peerGroupId: z.string().uuid().nullable().optional().describe('BGP peer group UUID'),
  prefixListInId: z.string().uuid().nullable().optional().describe('Inbound prefix list UUID'),
  prefixListOutId: z.string().uuid().nullable().optional().describe('Outbound prefix list UUID'),
  circuitId: z.string().uuid().nullable().optional().describe('UUID of the circuit carrying the session'),
  organizationId: z.string().uuid().nullable().optional().describe('Owning organization UUID'),
});
export type UpdateBgpSessionRequest = z.infer<typeof UpdateBgpSessionRequestSchema>;

export const BgpSessionListQuerySchema = PaginationQuerySchema.extend({
  deviceId: z.string().uuid().optional().describe('Filter by device UUID'),
  zoneId: z.string().uuid().optional().describe('Filter by the zone of the device the session runs on'),
  asnId: z.string().uuid().optional().describe('Filter by ASN UUID, matching the local or the remote side'),
  addressId: z
    .string()
    .uuid()
    .optional()
    .describe('Filter by IP address UUID, matching the local or the remote address'),
  peerGroupId: z.string().uuid().optional().describe('Filter by peer group UUID'),
  prefixListId: z.string().uuid().optional().describe('Filter by prefix list UUID, matching inbound or outbound use'),
  circuitId: z.string().uuid().optional().describe('Filter by the circuit carrying the session'),
  status: BgpSessionStatusSchema.optional().describe('Filter by session status'),
});
export type BgpSessionListQuery = z.infer<typeof BgpSessionListQuerySchema>;
export const BgpSessionListResponseSchema = createPaginatedResponseSchema(BgpSessionSchema);
export type BgpSessionListResponse = z.infer<typeof BgpSessionListResponseSchema>;
