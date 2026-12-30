import {
  DhcpMode,
  IpamRole,
  IpRangeStatus,
  IpStatus,
  IpxeBuildTarget,
  PrefixStatus,
  VlanStatus,
} from '@repo/database/enums';
import {
  BOOT_CODE_LIST,
  BOOT_SEVERITIES,
  CANONICAL_MAC_REGEX,
  CHANGELOG_ACTIONS,
  IPAM_CHANGELOG_TABLES,
  isIpv4,
} from '@repo/utils';
import { z } from 'zod';
import { ASN_MAX } from './asn';
import { BooleanQueryParamSchema, INT4_MAX } from './common';
import { EventActorTypeSchema } from './event-log';
import { createPaginatedResponseSchema, PaginationQuerySchema } from './pagination';
import { PLAIN_TEXT_RULES, plainTextInputSchema } from './plain-text';
import { zodEnumFromPrisma } from './prisma-enum';
import {
  DeviceRoleSummarySchema,
  DeviceSummarySchema,
  InterfaceSummarySchema,
  IpAddressSummarySchema,
  IpamRoleSummarySchema,
  OrganizationSummarySchema,
  PrefixSummarySchema,
  RackNameSummarySchema,
  TagSummarySchema,
  UserSummarySchema,
  VlanGroupSummarySchema,
  VlanSummarySchema,
  VrfSummarySchema,
  ZoneSummarySchema,
} from './summaries';
import { TagIdFilterSchema } from './tags';

export const PrefixStatusSchema = zodEnumFromPrisma(PrefixStatus);
export type { PrefixStatus };

export const IpamRoleSchema = zodEnumFromPrisma(IpamRole);
export type { IpamRole };

export const IpStatusSchema = zodEnumFromPrisma(IpStatus);
export type { IpStatus };

export const VlanStatusSchema = zodEnumFromPrisma(VlanStatus);
export type { VlanStatus };

export const VLAN_VID_MIN = 2;
export const VLAN_VID_MAX = 4094;
export const VLAN_VID_RANGE_MESSAGE = `VID must be between ${VLAN_VID_MIN} and ${VLAN_VID_MAX}`;

const RD_UINT16_MAX = 65535;
// No leading zeros: '065000:1' would dodge the verbatim rd uniqueness check as a duplicate of '65000:1'.
const RD_NUMBER = /^(0|[1-9]\d{0,9})$/;
export const ROUTE_DISTINGUISHER_MESSAGE =
  'Route distinguisher must be <ASN>:<number> or <IPv4>:<number> (e.g. 65000:1 or 192.0.2.1:1)';

// RFC 4364 section 4.2: type 0 is 2-byte ASN:4-byte number, type 1 is IPv4:2-byte number, type 2 is 4-byte ASN:2-byte number.
function isRouteDistinguisher(value: string): boolean {
  const separator = value.lastIndexOf(':');
  const admin = value.slice(0, separator);
  const assigned = value.slice(separator + 1);
  if (separator < 0 || !RD_NUMBER.test(assigned)) return false;
  const assignedNumber = Number(assigned);
  if (isIpv4(admin)) return assignedNumber <= RD_UINT16_MAX;
  if (!RD_NUMBER.test(admin)) return false;
  const adminNumber = Number(admin);
  if (adminNumber <= RD_UINT16_MAX) return assignedNumber <= ASN_MAX;
  return adminNumber <= ASN_MAX && assignedNumber <= RD_UINT16_MAX;
}

export const RouteDistinguisherSchema = z
  .string()
  .trim()
  .refine(isRouteDistinguisher, ROUTE_DISTINGUISHER_MESSAGE)
  .describe('RFC 4364 route distinguisher: <0-65535>:<0-4294967295>, <0-4294967295>:<0-65535> or <IPv4>:<0-65535>.');

/** `storedRd` lets an edit form resubmit a stored value that predates this validation unchanged. */
export function routeDistinguisherInputSchema(storedRd: string | null = null) {
  return z
    .string()
    .trim()
    .refine((value) => value === '' || value === storedRd || isRouteDistinguisher(value), ROUTE_DISTINGUISHER_MESSAGE)
    .describe(
      'Route distinguisher form input: empty, the unchanged stored value, or a valid RFC 4364 route distinguisher.',
    );
}

export const OptionalRouteDistinguisherInputSchema = routeDistinguisherInputSchema();

export const IpRangeStatusSchema = zodEnumFromPrisma(IpRangeStatus);
export type { IpRangeStatus };

export const VrfSchema = z.object({
  id: z.string().uuid().describe('Unique identifier of the VRF.'),
  name: z.string().describe('Human-readable name of the VRF (virtual routing & forwarding instance).'),
  rd: z.string().nullable().describe('Route distinguisher uniquely identifying this VRF, or null if unset.'),
  description: z.string().nullable().describe('Optional free-text description of the VRF.'),
  organizationId: z.string().uuid().describe('Identifier of the organization that owns this VRF.'),
  organization: OrganizationSummarySchema.describe('Organization that owns this VRF.'),
  zoneId: z.string().uuid().nullable().describe('Identifier of the zone this VRF is scoped to, or null.'),
  zone: ZoneSummarySchema.nullable().describe('Zone this VRF is scoped to, or null.'),
  prefixCount: z.number().int().describe('Number of active prefixes in this VRF.'),
  vlanCount: z.number().int().describe('Number of active VLANs in this VRF.'),
  ipAddressCount: z.number().int().describe('Number of active IP addresses in this VRF.'),
  ipRangeCount: z.number().int().describe('Number of active IP ranges in this VRF.'),
  tags: z.array(TagSummarySchema).describe('Tags assigned to this VRF, ordered by name.'),
  createdAt: z.coerce.date().describe('Timestamp when the VRF was created.'),
  updatedAt: z.coerce.date().describe('Timestamp when the VRF was last updated.'),
  deletedAt: z.coerce
    .date()
    .nullable()
    .describe('Timestamp when the VRF was archived (soft-deleted), or null if active.'),
});
export type Vrf = z.infer<typeof VrfSchema>;

// Netplan bond params: keys are interpolated verbatim into rendered YAML (a non-identifier key could inject
// stanzas) and values must be scalars — a nested object would serialize to "[object Object]" and mis-configure the bond.
export const BondParametersSchema = z
  .record(
    z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]*$/, 'bond parameter key must be a plain identifier'),
    z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]),
  )
  .refine((obj) => Object.keys(obj).length > 0, 'bond parameters must not be empty — use null to disable bonding');
export type BondParameters = z.infer<typeof BondParametersSchema>;

export const PrefixSchema = z.object({
  id: z.string().uuid().describe('Unique identifier of the prefix.'),
  prefix: z.string().describe('CIDR network block (e.g. "10.0.0.0/24").'),
  status: PrefixStatusSchema.describe(
    'Lifecycle status: CONTAINER (holds child prefixes), ACTIVE, RESERVED, or DEPRECATED.',
  ),
  role: IpamRoleSchema.nullable().describe(
    'Functional role of the prefix (e.g. MANAGEMENT for out-of-band device management), or null if unset. A zone-scoped MANAGEMENT prefix is what the commissioning network scan enumerates.',
  ),
  description: z.string().nullable().describe('Optional free-text description of the prefix.'),
  zoneId: z
    .string()
    .uuid()
    .nullable()
    .describe('Identifier of the zone (data center) this prefix belongs to, or null if not zone-scoped.'),
  organizationId: z.string().uuid().describe('Identifier of the organization that owns this prefix.'),
  vrfId: z
    .string()
    .uuid()
    .nullable()
    .describe('Identifier of the VRF this prefix belongs to, or null for the global table.'),
  parentId: z
    .string()
    .uuid()
    .nullable()
    .describe('Identifier of the parent prefix this is nested under, or null if top-level.'),
  vlanId: z.string().uuid().nullable().describe('Identifier of the VLAN associated with this prefix, or null if none.'),
  vrrpVipId: z
    .string()
    .uuid()
    .nullable()
    .describe(
      "Identifier of the IP address advertised to the zone's zone controllers as this prefix's VRRP floating IP, or " +
        'null if unset. The NIC to bind it on per zone controller is set separately (see the VRRP bindings endpoints).',
    ),
  associatedPrefixId: z
    .string()
    .uuid()
    .nullable()
    .describe('Identifier of the prefix this one is paired with (e.g. the IPv6 twin of an IPv4 prefix), or null.'),
  prefixRoleId: z
    .string()
    .uuid()
    .nullable()
    .describe(
      'Identifier of the linked prefix/VLAN role (slug catalog) netplan uses for VLAN route metrics, or null if unset.',
    ),
  bondParameters: BondParametersSchema.nullable().describe(
    'Netplan bond parameters emitted for bonded interfaces on this prefix, or null when not bonding.',
  ),
  createdAt: z.coerce.date().describe('Timestamp when the prefix was created.'),
  updatedAt: z.coerce.date().describe('Timestamp when the prefix was last updated.'),
  deletedAt: z.coerce
    .date()
    .nullable()
    .describe('Timestamp when the prefix was archived (soft-deleted), or null if active.'),
});
export type Prefix = z.infer<typeof PrefixSchema>;

export const PrefixUtilizationSummarySchema = z.object({
  used: z.number().int().describe('Number of active IP address records inside the prefix, in its VRF.'),
  size: z
    .string()
    .nullable()
    .describe(
      'Usable addresses as a decimal string so IPv6 sizes stay exact (IPv4 excludes network and broadcast); null when unparseable.',
    ),
  percent: z
    .number()
    .nullable()
    .describe('Share of the usable addresses in use, 0-100 with two decimals; null when the size is unknown or zero.'),
});
export type PrefixUtilizationSummary = z.infer<typeof PrefixUtilizationSummarySchema>;

export const PrefixDetailSchema = PrefixSchema.extend({
  vrf: VrfSummarySchema.nullable().describe('VRF the prefix belongs to, or null for the global table.'),
  zone: ZoneSummarySchema.nullable().describe('Zone the prefix belongs to, or null if not zone-scoped.'),
  vlan: VlanSummarySchema.nullable().describe('VLAN carrying the prefix, or null if none.'),
  prefixRole: IpamRoleSummarySchema.nullable().describe('IPAM role linked to the prefix, or null if unset.'),
  parent: PrefixSummarySchema.nullable().describe(
    'Smallest other prefix in the same VRF that contains this one, or null when the prefix is top-level.',
  ),
  associatedPrefix: PrefixSummarySchema.nullable().describe('Prefix this one is paired with, or null.'),
  gatewayIp: IpAddressSummarySchema.nullable().describe("IP address designated as the prefix's gateway, or null."),
  vrrpVip: IpAddressSummarySchema.nullable().describe("IP address used as the prefix's VRRP floating IP, or null."),
  utilization: PrefixUtilizationSummarySchema.describe('How much of the prefix is assigned to IP addresses.'),
  childCount: z.number().int().describe('Number of active prefixes inside this one, in the same VRF.'),
  ipRangeCount: z.number().int().describe('Number of active IP ranges carved from this prefix.'),
  tags: z.array(TagSummarySchema).describe('Tags assigned to this prefix, ordered by name.'),
});
export type PrefixDetail = z.infer<typeof PrefixDetailSchema>;

export const VrrpBindingSchema = z.object({
  bridgeId: z
    .string()
    .uuid()
    .describe(
      "Identifier of a zone controller (a Device with the stored Bridge role) in the prefix's zone that binds the VIP.",
    ),
  iface: z
    .string()
    .min(1)
    .max(15)
    .describe(
      'That zone controller\'s own NIC name to bind the VIP on (e.g. "eth0.100"), max 15 chars (Linux IFNAMSIZ-1). Chosen from its interfaces.',
    ),
});
export type VrrpBinding = z.infer<typeof VrrpBindingSchema>;

export const PrefixVrrpBindingSchema = VrrpBindingSchema.extend({
  bridge: DeviceSummarySchema.describe('Zone controller that binds the VIP.'),
});
export type PrefixVrrpBinding = z.infer<typeof PrefixVrrpBindingSchema>;

export const VrrpBindingsSchema = z
  .array(VrrpBindingSchema)
  .superRefine((bindings, ctx) => {
    const seen = new Set<string>();
    bindings.forEach((binding, index) => {
      if (seen.has(binding.bridgeId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Duplicate zone controller in VRRP bindings',
          path: [index, 'bridgeId'],
        });
      }
      seen.add(binding.bridgeId);
    });
  })
  .describe('NIC bindings per zone controller for the VIP; each zone controller may appear at most once.');

export const SetPrefixVrrpVipRequestSchema = z.object({
  vrrpVipId: z
    .string()
    .uuid()
    .describe('Identifier of an existing IP address (within this prefix) to advertise as the VRRP floating IP.'),
  bindings: VrrpBindingsSchema.describe(
    'Per zone controller NIC bindings: each zone controller that should hold the VIP, with its own NIC name ' +
      '(each zone controller at most once). Zone controllers in the zone that are omitted will not bind the ' +
      'VIP. Replaces any existing bindings for this prefix.',
  ),
});
export type SetPrefixVrrpVipRequest = z.infer<typeof SetPrefixVrrpVipRequestSchema>;
export const IpAddressSchema = z.object({
  id: z.string().uuid().describe('Unique identifier of the IP address record.'),
  address: z.string().describe('IP address, optionally in CIDR notation with a host mask (e.g. "10.0.0.5/24").'),
  status: IpStatusSchema.describe('Lifecycle status: ACTIVE, RESERVED, DEPRECATED, or DHCP (assigned dynamically).'),
  dnsName: z.string().nullable().describe('DNS hostname associated with this address, or null if none.'),
  organizationId: z.string().uuid().describe('Identifier of the organization that owns this IP address.'),
  vrfId: z
    .string()
    .uuid()
    .nullable()
    .describe('Identifier of the VRF this address belongs to, or null for the global table.'),
  interfaceId: z
    .string()
    .uuid()
    .nullable()
    .describe('UUID of the interface this address is assigned to, or null if unassigned.'),
  natInsideId: z
    .string()
    .uuid()
    .nullable()
    .describe('UUID of the inside IP address this one is the NAT outside address for, or null.'),
  createdAt: z.coerce.date().describe('Timestamp when the IP address record was created.'),
  updatedAt: z.coerce.date().describe('Timestamp when the IP address record was last updated.'),
  deletedAt: z.coerce
    .date()
    .nullable()
    .describe('Timestamp when the IP address was archived (soft-deleted), or null if active.'),
});
export type IpAddress = z.infer<typeof IpAddressSchema>;

export const IpAddressReadSchema = IpAddressSchema.extend({
  vrf: VrfSummarySchema.nullable().describe('VRF the address belongs to, or null for the global table.'),
  organization: OrganizationSummarySchema.describe('Organization that owns the address.'),
  interface: InterfaceSummarySchema.extend({
    device: DeviceRoleSummarySchema.extend({
      zone: ZoneSummarySchema.nullable().describe('Zone the device belongs to, or null if unset.'),
      rack: RackNameSummarySchema.nullable().describe('Rack the device is mounted in, or null if unracked.'),
    }).describe('Device that owns the interface.'),
  })
    .nullable()
    .describe('Interface the address is assigned to, with its device, or null if unassigned.'),
  natInside: IpAddressSummarySchema.nullable().describe('Inside IP address this one translates to, or null.'),
  natOutside: z
    .array(IpAddressSummarySchema)
    .describe('Outside IP addresses that translate to this one, ordered by address.'),
  parentPrefix: PrefixSummarySchema.nullable().describe(
    'Smallest prefix in the same VRF that contains the address, or null when none does.',
  ),
  tags: z.array(TagSummarySchema).describe('Tags assigned to this address, ordered by name.'),
});
export type IpAddressRead = z.infer<typeof IpAddressReadSchema>;

const PrimaryIpSlotSchema = z
  .enum(['primaryIp4', 'primaryIp6', 'oobIp'])
  .describe('Device slot the address fills: primary IPv4, primary IPv6, or out-of-band.');

export const IpAddressDetailSchema = IpAddressReadSchema.extend({
  parentPrefixes: z
    .array(
      PrefixSummarySchema.extend({
        status: PrefixStatusSchema.describe('Lifecycle status of the prefix.'),
        zone: ZoneSummarySchema.nullable().describe('Zone the prefix belongs to, or null if not zone-scoped.'),
      }),
    )
    .describe('Every prefix in the same VRF that contains the address, most specific first.'),
  primaryForDevices: z
    .array(
      z.object({
        device: DeviceRoleSummarySchema.describe('Device that uses this address as a primary or OOB IP.'),
        slots: z.array(PrimaryIpSlotSchema).describe('Slots on the device this address fills.'),
      }),
    )
    .describe('Devices that use this address as their primary IPv4, primary IPv6 or OOB IP.'),
  deployments: z
    .array(
      z.object({
        id: z.string().uuid().describe('Deployment UUID'),
        nickname: z.string().describe('Customer-chosen deployment nickname; empty when unset.'),
        side: z.enum(['public', 'private']).describe('Whether the address is the public or private deployment IP.'),
        customer: OrganizationSummarySchema.describe('Customer organization that owns the deployment.'),
        server: DeviceRoleSummarySchema.describe('Server device the deployment runs on.'),
        startDate: z.coerce.date().describe('When the deployment started.'),
        endDate: z.coerce.date().nullable().describe('When the deployment ended, or null while it is running.'),
      }),
    )
    .describe('Deployments that use this address as their public or private IP, newest first.'),
});
export type IpAddressDetail = z.infer<typeof IpAddressDetailSchema>;

export const VlanSchema = z.object({
  id: z.string().uuid().describe('Unique identifier of the VLAN.'),
  name: z.string().describe('Human-readable name of the VLAN (layer-2 segment).'),
  vid: z.number().int().describe(`802.1Q VLAN ID (${VLAN_VID_MIN}–${VLAN_VID_MAX}).`),
  description: z.string().nullable().describe('Optional free-text description of the VLAN.'),
  status: VlanStatusSchema.describe('Lifecycle status: ACTIVE, RESERVED, or DEPRECATED.'),
  role: IpamRoleSchema.nullable().describe('Functional role of the VLAN, or null if unset.'),
  tagServers: z
    .boolean()
    .describe('Whether netplan tags this VLAN on servers; false renders it untagged on the parent.'),
  tagBridges: z
    .boolean()
    .describe('Whether netplan tags this VLAN on zone controllers; false renders it untagged on the parent.'),
  organizationId: z.string().uuid().describe('Identifier of the organization that owns this VLAN.'),
  vrfId: z
    .string()
    .uuid()
    .nullable()
    .describe('Identifier of the VRF this VLAN belongs to, or null for the global table.'),
  vrf: VrfSummarySchema.nullable().describe('VRF this VLAN belongs to, or null for the global table.'),
  zoneId: z.string().uuid().nullable().describe('Identifier of the zone this VLAN is scoped to, or null.'),
  zone: ZoneSummarySchema.nullable().describe('Zone this VLAN is scoped to, or null.'),
  vlanGroupId: z.string().uuid().nullable().describe('Identifier of the VLAN group this VLAN belongs to, or null.'),
  vlanGroup: VlanGroupSummarySchema.nullable().describe('VLAN group this VLAN belongs to, or null.'),
  prefixCount: z.number().int().describe('Number of active prefixes carried on this VLAN.'),
  tags: z.array(TagSummarySchema).describe('Tags assigned to this VLAN, ordered by name.'),
  createdAt: z.coerce.date().describe('Timestamp when the VLAN was created.'),
  updatedAt: z.coerce.date().describe('Timestamp when the VLAN was last updated.'),
  deletedAt: z.coerce
    .date()
    .nullable()
    .describe('Timestamp when the VLAN was archived (soft-deleted), or null if active.'),
});
export type Vlan = z.infer<typeof VlanSchema>;

export const IpRangeSchema = z.object({
  id: z.string().uuid().describe('Unique identifier of the IP range.'),
  start: z.string().describe('First IP address in the contiguous range (inclusive).'),
  end: z.string().describe('Last IP address in the contiguous range (inclusive).'),
  status: IpRangeStatusSchema.describe('Lifecycle status: ACTIVE, RESERVED, or DEPRECATED.'),
  purpose: z.string().nullable().describe('Optional free-text purpose of the range (e.g. "DHCP pool"), or null.'),
  organizationId: z.string().uuid().describe('Identifier of the organization that owns this IP range.'),
  prefixId: z.string().uuid().describe('Identifier of the parent prefix that contains this range.'),
  vrfId: z
    .string()
    .uuid()
    .nullable()
    .describe('Identifier of the VRF this range belongs to, or null for the global table.'),
  zoneId: z.string().uuid().nullable().describe('Identifier of the zone the range serves, or null when unscoped.'),
  roleId: z.string().uuid().nullable().describe('Identifier of the IPAM role of the range, or null when unset.'),
  prefix: PrefixSummarySchema.describe('Parent prefix that contains this range.'),
  vrf: VrfSummarySchema.nullable().describe('VRF of the range, or null for the global table.'),
  zone: ZoneSummarySchema.nullable().describe('Zone the range serves, or null when unscoped.'),
  role: IpamRoleSummarySchema.nullable().describe('IPAM role of the range, or null when unset.'),
  size: z
    .string()
    .nullable()
    .describe('Number of addresses in the range, as a decimal string so IPv6 sizes stay exact; null when unparseable.'),
  usedCount: z.number().int().describe('Number of active IP address records that fall inside the range.'),
  tags: z.array(TagSummarySchema).describe('Tags assigned to this IP range, ordered by name.'),
  createdAt: z.coerce.date().describe('Timestamp when the IP range was created.'),
  updatedAt: z.coerce.date().describe('Timestamp when the IP range was last updated.'),
  deletedAt: z.coerce
    .date()
    .nullable()
    .describe('Timestamp when the IP range was archived (soft-deleted), or null if active.'),
});
export type IpRange = z.infer<typeof IpRangeSchema>;

export function vrfNameInputSchema(storedName: string | null = null) {
  return plainTextInputSchema('VRF name', storedName, {
    min: 1,
    max: 100,
    minMessage: 'VRF name is required',
    maxMessage: 'VRF name must be at most 100 characters',
  });
}

export const VrfNameSchema = vrfNameInputSchema();

export function vrfDescriptionInputSchema(storedDescription: string | null = null) {
  return plainTextInputSchema('VRF description', storedDescription);
}

const VrfDescriptionSchema = vrfDescriptionInputSchema();

export const CreateVrfRequestSchema = z.object({
  name: VrfNameSchema.describe(
    `Human-readable name for the new VRF, 1–100 characters once surrounding whitespace is trimmed. ${PLAIN_TEXT_RULES}`,
  ),
  rd: RouteDistinguisherSchema.optional().describe('Optional route distinguisher uniquely identifying the VRF.'),
  description: VrfDescriptionSchema.optional().describe(
    `Optional free-text description of the VRF. ${PLAIN_TEXT_RULES}`,
  ),
  zoneId: z.string().uuid().nullable().optional().describe('Zone to scope the VRF to, or null for none.'),
});
export type CreateVrfRequest = z.infer<typeof CreateVrfRequestSchema>;

export const UpdateVrfRequestSchema = z.object({
  name: VrfNameSchema.optional().describe(
    `New name for the VRF, 1–100 characters once surrounding whitespace is trimmed; omit to leave unchanged. ${PLAIN_TEXT_RULES}`,
  ),
  rd: RouteDistinguisherSchema.nullable()
    .optional()
    .describe('New route distinguisher, or null to clear it; omit to leave unchanged.'),
  description: VrfDescriptionSchema.nullable()
    .optional()
    .describe(`New description, or null to clear it; omit to leave unchanged. ${PLAIN_TEXT_RULES}`),
  zoneId: z.string().uuid().nullable().optional().describe('New zone, or null to clear it; omit to leave unchanged.'),
});
export type UpdateVrfRequest = z.infer<typeof UpdateVrfRequestSchema>;

export const VrfListQuerySchema = PaginationQuerySchema.extend({
  search: PaginationQuerySchema.shape.search.describe(
    'Case-insensitive text filter matched against VRF name, route distinguisher and description.',
  ),
  zoneId: z.string().uuid().optional().describe('Only return VRFs scoped to this zone.'),
  tagId: TagIdFilterSchema,
  includeArchived: BooleanQueryParamSchema.optional().describe(
    'Include soft-deleted (archived) records when true. Defaults to excluding them.',
  ),
});
export type VrfListQuery = z.infer<typeof VrfListQuerySchema>;
export const VrfListResponseSchema = createPaginatedResponseSchema(VrfSchema);

export function prefixDescriptionInputSchema(storedDescription: string | null = null) {
  return plainTextInputSchema('Prefix description', storedDescription);
}

const PrefixDescriptionSchema = prefixDescriptionInputSchema();

export const CreatePrefixRequestSchema = z.object({
  prefix: z
    .string()
    .trim()
    .min(1)
    .describe('CIDR notation (e.g. 10.0.0.0/24); host bits are cleared, so 10.0.0.1/24 is stored as 10.0.0.0/24'),
  status: PrefixStatusSchema.optional().describe('Lifecycle status; defaults to ACTIVE if omitted.'),
  role: IpamRoleSchema.nullable()
    .optional()
    .describe('Functional role to assign (e.g. MANAGEMENT for commissioning scans), or null for none.'),
  description: PrefixDescriptionSchema.nullable()
    .optional()
    .describe(`Optional free-text description of the prefix. ${PLAIN_TEXT_RULES}`),
  zoneId: z
    .string()
    .uuid()
    .nullable()
    .optional()
    .describe('Zone (data center) to scope the prefix to, or null if not zone-scoped.'),
  vrfId: z.string().uuid().nullable().optional().describe('VRF to assign the prefix to, or null for the global table.'),
  parentId: z
    .string()
    .uuid()
    .nullable()
    .optional()
    .describe('Parent prefix to nest this under, or null for top-level.'),
  prefixRoleId: z
    .string()
    .uuid()
    .nullable()
    .optional()
    .describe('Prefix/VLAN role (slug catalog) to link — netplan reads its slug for VLAN route metrics; or null.'),
  bondParameters: BondParametersSchema.nullable()
    .optional()
    .describe('Netplan bond parameters to emit for bonded interfaces on this prefix, or null for no bonding.'),
});
export type CreatePrefixRequest = z.infer<typeof CreatePrefixRequestSchema>;

export const UpdatePrefixRequestSchema = z.object({
  status: PrefixStatusSchema.optional().describe('New lifecycle status; omit to leave unchanged.'),
  role: IpamRoleSchema.nullable()
    .optional()
    .describe('New functional role, or null to clear it; omit to leave unchanged.'),
  description: PrefixDescriptionSchema.nullable()
    .optional()
    .describe(`New description, or null to clear it; omit to leave unchanged. ${PLAIN_TEXT_RULES}`),
  zoneId: z
    .string()
    .uuid()
    .nullable()
    .optional()
    .describe('New zone (data center) assignment, or null to clear it; omit to leave unchanged.'),
  vrfId: z
    .string()
    .uuid()
    .nullable()
    .optional()
    .describe('New VRF assignment, or null for the global table; omit to leave unchanged.'),
  parentId: z
    .string()
    .uuid()
    .nullable()
    .optional()
    .describe('New parent prefix, or null for top-level; omit to leave unchanged.'),
  vlanId: z
    .string()
    .uuid()
    .nullable()
    .optional()
    .describe('New VLAN association, or null to clear it; omit to leave unchanged.'),
  prefixRoleId: z
    .string()
    .uuid()
    .nullable()
    .optional()
    .describe('New prefix/VLAN role link, or null to clear it; omit to leave unchanged.'),
  bondParameters: BondParametersSchema.nullable()
    .optional()
    .describe('New netplan bond parameters, or null to clear bonding; omit to leave unchanged.'),
});
export type UpdatePrefixRequest = z.infer<typeof UpdatePrefixRequestSchema>;

export const PrefixListQuerySchema = PaginationQuerySchema.extend({
  search: PaginationQuerySchema.shape.search.describe(
    'Case-insensitive text filter matched against the prefix CIDR and description.',
  ),
  zoneId: z
    .union([z.string().uuid(), z.literal('null')])
    .optional()
    .describe('Only return prefixes in this zone; the literal "null" returns prefixes with no zone.'),
  contains: z.string().trim().ip().optional().describe('Only return prefixes that contain this IP address.'),
  vrfId: z.string().uuid().optional().describe('Only return prefixes belonging to this VRF.'),
  status: PrefixStatusSchema.optional().describe('Only return prefixes with this lifecycle status.'),
  parentId: z.string().uuid().optional().describe('Only return prefixes nested directly under this parent prefix.'),
  vlanId: z.string().uuid().optional().describe('Only return prefixes associated with this VLAN.'),
  prefixRoleId: z.string().uuid().optional().describe('Only return prefixes with this IPAM role.'),
  withinPrefixId: z
    .string()
    .uuid()
    .optional()
    .describe("Only return prefixes strictly inside this prefix's network, in the same VRF (its child prefixes)."),
  tagId: TagIdFilterSchema,
  includeArchived: BooleanQueryParamSchema.optional().describe(
    'Include soft-deleted (archived) records when true. Defaults to excluding them.',
  ),
});
export type PrefixListQuery = z.infer<typeof PrefixListQuerySchema>;
export const PrefixListResponseSchema = createPaginatedResponseSchema(PrefixDetailSchema);

const PREFIX_TREE_MAX_DEPTH = 6;

export const PrefixTreeQuerySchema = z
  .object({
    vrfId: z.string().uuid().optional().describe('Only prefixes in this VRF.'),
    zoneId: z.string().uuid().optional().describe('Only prefixes in this zone.'),
    rootId: z
      .string()
      .uuid()
      .optional()
      .describe('Only this prefix and the prefixes inside it, in its VRF; used to expand a node lazily.'),
    depth: z.coerce
      .number()
      .int()
      .min(1)
      .max(PREFIX_TREE_MAX_DEPTH)
      .default(3)
      .describe('Levels to return; nodes at the last level carry childCount but no children.'),
  })
  .refine((query) => query.vrfId || query.zoneId || query.rootId, {
    message: 'Pass vrfId, zoneId or rootId',
  });
export type PrefixTreeQuery = z.infer<typeof PrefixTreeQuerySchema>;

const PrefixTreeNodeBaseSchema = z.object({
  id: z.string().uuid().describe('Prefix UUID.'),
  prefix: z.string().describe('Network in CIDR notation.'),
  status: PrefixStatusSchema.describe('Prefix lifecycle status.'),
  role: IpamRoleSchema.nullable().describe('Prefix role, or null if unset.'),
  vrf: VrfSummarySchema.nullable().describe('VRF the prefix belongs to, or null for the global table.'),
  zone: ZoneSummarySchema.nullable().describe('Zone the prefix belongs to, or null if not zone-scoped.'),
  utilization: PrefixUtilizationSummarySchema.describe('IP addresses in use against the usable size.'),
  depth: z.number().int().describe('Level in the returned tree, 1 for the roots.'),
  childCount: z.number().int().describe('Prefixes directly inside this one, including those not returned.'),
});

export type PrefixTreeNode = z.infer<typeof PrefixTreeNodeBaseSchema> & {
  children?: PrefixTreeNode[];
};

export const PrefixTreeNodeSchema: z.ZodType<PrefixTreeNode> = PrefixTreeNodeBaseSchema.extend({
  children: z
    .lazy(() => z.array(PrefixTreeNodeSchema))
    .optional()
    .describe('Prefixes directly inside this one; omitted past the depth limit.'),
});

export const PrefixTreeResponseSchema = z
  .array(PrefixTreeNodeSchema)
  .describe('Top-level prefixes in scope, each with its nested children.');

export const CreateIpAddressRequestSchema = z.object({
  address: z.string().trim().min(1).describe('IP address to create, optionally in CIDR notation (e.g. "10.0.0.5/24").'),
  status: IpStatusSchema.optional().describe('Lifecycle status; defaults to ACTIVE if omitted.'),
  dnsName: z.string().trim().optional().describe('Optional DNS hostname to associate with the address.'),
  vrfId: z
    .string()
    .uuid()
    .nullable()
    .optional()
    .describe('VRF to assign the address to, or null for the global table.'),
  interfaceId: z
    .string()
    .uuid()
    .optional()
    .describe('Interface to assign this address to on creation; omit to leave the address unassigned.'),
  natInsideId: z
    .string()
    .uuid()
    .optional()
    .describe('Inside IP address this one is the NAT outside address for; omit for none.'),
});
export type CreateIpAddressRequest = z.infer<typeof CreateIpAddressRequestSchema>;

export const UpdateIpAddressRequestSchema = z.object({
  status: IpStatusSchema.optional().describe('New lifecycle status; omit to leave unchanged.'),
  dnsName: z
    .string()
    .trim()
    .nullable()
    .optional()
    .describe('New DNS hostname, or null to clear it; omit to leave unchanged.'),
  vrfId: z
    .string()
    .uuid()
    .nullable()
    .optional()
    .describe('New VRF assignment, or null for the global table; omit to leave unchanged.'),
  interfaceId: z
    .string()
    .uuid()
    .nullable()
    .optional()
    .describe('Interface to assign this address to, or null to unassign it; omit to leave unchanged.'),
  natInsideId: z
    .string()
    .uuid()
    .nullable()
    .optional()
    .describe('Inside IP address for NAT, or null to clear it; omit to leave unchanged.'),
});
export type UpdateIpAddressRequest = z.infer<typeof UpdateIpAddressRequestSchema>;

export const IpAddressListQuerySchema = PaginationQuerySchema.extend({
  search: PaginationQuerySchema.shape.search.describe(
    'Case-insensitive text filter matched against the address and DNS name.',
  ),
  vrfId: z.string().uuid().optional().describe('Only return addresses belonging to this VRF.'),
  status: IpStatusSchema.optional().describe('Only return addresses with this lifecycle status.'),
  prefix: z.string().trim().optional().describe('Only return addresses that fall within this CIDR prefix.'),
  ipRangeId: z
    .string()
    .uuid()
    .optional()
    .describe("Only return addresses between this IP range's start and end, in the range's VRF."),
  prefixId: z
    .string()
    .uuid()
    .optional()
    .describe("Only return addresses inside this prefix's network, in the prefix's VRF."),
  zoneId: z.string().uuid().optional().describe('Only return addresses on interfaces of devices in this zone.'),
  deviceId: z.string().uuid().optional().describe('Only return addresses on interfaces of this device.'),
  interfaceId: z.string().uuid().optional().describe('Only return addresses assigned to this interface.'),
  natInsideId: z
    .string()
    .uuid()
    .optional()
    .describe('Only return NAT outside addresses that translate to this inside address.'),
  tagId: TagIdFilterSchema,
  includeArchived: BooleanQueryParamSchema.optional().describe(
    'Include soft-deleted (archived) records when true. Defaults to excluding them.',
  ),
});
export type IpAddressListQuery = z.infer<typeof IpAddressListQuerySchema>;
export const IpAddressListResponseSchema = createPaginatedResponseSchema(IpAddressReadSchema);

export const DetectPrefixOverlapRequestSchema = z.object({
  prefix: z.string().trim().min(1).describe('Candidate CIDR network block to test for overlap.'),
  vrfId: z
    .string()
    .uuid()
    .nullable()
    .optional()
    .describe('VRF scope for the overlap check, or null for the global table.'),
  excludePrefixId: z
    .string()
    .uuid()
    .optional()
    .describe('Prefix to exclude from the check, e.g. the prefix being edited.'),
});
export type DetectPrefixOverlapRequest = z.infer<typeof DetectPrefixOverlapRequestSchema>;

export const ValidatePrefixGatewayRequestSchema = z.object({
  prefixId: z.string().uuid().describe('Identifier of the prefix the gateway would be applied to.'),
  gatewayIpId: z.string().uuid().describe('Identifier of the candidate gateway IP address.'),
});
export type ValidatePrefixGatewayRequest = z.infer<typeof ValidatePrefixGatewayRequestSchema>;

export const ValidatePrefixGatewayResultSchema = z.object({
  valid: z.boolean().describe("True if the IP address is eligible to serve as the prefix's gateway."),
  reason: z.string().nullable().describe('Explanation when the gateway is not valid, or null when valid.'),
});
export type ValidatePrefixGatewayResult = z.infer<typeof ValidatePrefixGatewayResultSchema>;

export const PrefixOverlapResultSchema = z.object({
  hasOverlap: z.boolean().describe('True if the candidate prefix overlaps an existing prefix.'),
  conflictingPrefixId: z
    .string()
    .uuid()
    .nullable()
    .describe('Identifier of the overlapping prefix, or null if there is no overlap.'),
  conflictingPrefix: z.string().nullable().describe('CIDR of the overlapping prefix, or null if there is no overlap.'),
});
export type PrefixOverlapResult = z.infer<typeof PrefixOverlapResultSchema>;

export const PrefixUtilizationSchema = z.object({
  prefixId: z.string().uuid().describe('Identifier of the prefix these utilization figures describe.'),
  prefix: z.string().describe('CIDR network block of the prefix.'),
  family: z.number().int().describe('IP family of the prefix (4 for IPv4, 6 for IPv6).'),
  assignedIps: z.number().int().describe('Count of host addresses currently assigned within the prefix.'),
  poolCapacity: z.number().int().describe('Total number of host addresses the prefix can hold.'),
  availableIps: z.number().int().describe('Count of host addresses still available for assignment.'),
  utilizationPercent: z.number().describe("Percentage of the prefix's capacity that is assigned (0–100)."),
});
export type PrefixUtilization = z.infer<typeof PrefixUtilizationSchema>;

export const AllocateNextPrefixRequestSchema = z.object({
  targetMask: z.number().int().min(0).max(128).describe('Desired CIDR mask length for the new child prefix (e.g. 24).'),
  status: PrefixStatusSchema.optional().describe(
    'Lifecycle status for the allocated prefix; defaults to ACTIVE if omitted.',
  ),
});
export type AllocateNextPrefixRequest = z.infer<typeof AllocateNextPrefixRequestSchema>;

export const VlanListQuerySchema = PaginationQuerySchema.extend({
  search: PaginationQuerySchema.shape.search.describe(
    'Case-insensitive text filter matched against VLAN name and description, or an exact VLAN ID.',
  ),
  vrfId: z.string().uuid().optional().describe('Only return VLANs belonging to this VRF.'),
  zoneId: z.string().uuid().optional().describe('Only return VLANs scoped to this zone.'),
  vlanGroupId: z.string().uuid().optional().describe('Only return VLANs in this VLAN group.'),
  role: IpamRoleSchema.optional().describe('Only return VLANs with this role.'),
  status: VlanStatusSchema.optional().describe('Only return VLANs with this lifecycle status.'),
  tagId: TagIdFilterSchema,
  includeArchived: BooleanQueryParamSchema.optional().describe(
    'Include soft-deleted (archived) records when true. Defaults to excluding them.',
  ),
});
export type VlanListQuery = z.infer<typeof VlanListQuerySchema>;
export const VlanListResponseSchema = createPaginatedResponseSchema(VlanSchema);

export function vlanNameInputSchema(storedName: string | null = null) {
  return plainTextInputSchema('VLAN name', storedName, {
    min: 1,
    max: 100,
    minMessage: 'VLAN name is required',
    maxMessage: 'VLAN name must be at most 100 characters',
  });
}

export const VlanNameSchema = vlanNameInputSchema();

export function vlanDescriptionInputSchema(storedDescription: string | null = null) {
  return plainTextInputSchema('VLAN description', storedDescription);
}

export const VlanDescriptionSchema = vlanDescriptionInputSchema();

export const CreateVlanRequestSchema = z.object({
  name: VlanNameSchema.describe(
    `Human-readable name for the new VLAN, 1–100 characters once surrounding whitespace is trimmed. ${PLAIN_TEXT_RULES}`,
  ),
  vid: z
    .number()
    .int()
    .min(VLAN_VID_MIN)
    .max(VLAN_VID_MAX)
    .describe(`802.1Q VLAN ID (${VLAN_VID_MIN}–${VLAN_VID_MAX}).`),
  description: VlanDescriptionSchema.optional().describe(
    `Optional free-text description of the VLAN. ${PLAIN_TEXT_RULES}`,
  ),
  status: VlanStatusSchema.optional().describe('Lifecycle status; defaults to ACTIVE if omitted.'),
  vrfId: z.string().uuid().nullable().optional().describe('VRF to assign the VLAN to, or null for the global table.'),
  zoneId: z.string().uuid().nullable().optional().describe('Zone to scope the VLAN to, or null for none.'),
  vlanGroupId: z.string().uuid().nullable().optional().describe('VLAN group to place the VLAN in, or null for none.'),
  role: IpamRoleSchema.nullable().optional().describe('Functional role of the VLAN, or null for none.'),
  tagServers: z.boolean().optional().describe('Whether netplan tags this VLAN on servers; defaults to true.'),
  tagBridges: z.boolean().optional().describe('Whether netplan tags this VLAN on zone controllers; defaults to true.'),
});
export type CreateVlanRequest = z.infer<typeof CreateVlanRequestSchema>;

export const UpdateVlanRequestSchema = z.object({
  name: VlanNameSchema.optional().describe(
    `New name for the VLAN, 1–100 characters once surrounding whitespace is trimmed; omit to leave unchanged. ${PLAIN_TEXT_RULES}`,
  ),
  vid: z
    .number()
    .int()
    .min(VLAN_VID_MIN)
    .max(VLAN_VID_MAX)
    .optional()
    .describe(`New 802.1Q VLAN ID (${VLAN_VID_MIN}–${VLAN_VID_MAX}); omit to leave unchanged.`),
  description: VlanDescriptionSchema.nullable()
    .optional()
    .describe(`New description, or null to clear it; omit to leave unchanged. ${PLAIN_TEXT_RULES}`),
  status: VlanStatusSchema.optional().describe('New lifecycle status; omit to leave unchanged.'),
  vrfId: z
    .string()
    .uuid()
    .nullable()
    .optional()
    .describe('New VRF assignment, or null for the global table; omit to leave unchanged.'),
  zoneId: z.string().uuid().nullable().optional().describe('New zone, or null to clear it; omit to leave unchanged.'),
  vlanGroupId: z
    .string()
    .uuid()
    .nullable()
    .optional()
    .describe('New VLAN group, or null to clear it; omit to leave unchanged.'),
  role: IpamRoleSchema.nullable().optional().describe('New role, or null to clear it; omit to leave unchanged.'),
  tagServers: z.boolean().optional().describe('New server tagging flag; omit to leave unchanged.'),
  tagBridges: z.boolean().optional().describe('New zone controller tagging flag; omit to leave unchanged.'),
});
export type UpdateVlanRequest = z.infer<typeof UpdateVlanRequestSchema>;

export const IpRangeListQuerySchema = PaginationQuerySchema.extend({
  search: PaginationQuerySchema.shape.search.describe(
    'Case-insensitive text filter matched against the start address, end address and purpose.',
  ),
  prefixId: z.string().uuid().optional().describe('Only return ranges contained within this parent prefix.'),
  vrfId: z.string().uuid().optional().describe('Only return ranges belonging to this VRF.'),
  status: IpRangeStatusSchema.optional().describe('Only return ranges with this lifecycle status.'),
  zoneId: z.string().uuid().optional().describe('Only return ranges serving this zone.'),
  roleId: z.string().uuid().optional().describe('Only return ranges with this IPAM role.'),
  tagId: TagIdFilterSchema,
  includeArchived: BooleanQueryParamSchema.optional().describe(
    'Include soft-deleted (archived) records when true. Defaults to excluding them.',
  ),
});
export type IpRangeListQuery = z.infer<typeof IpRangeListQuerySchema>;
export const IpRangeListResponseSchema = createPaginatedResponseSchema(IpRangeSchema);

export const CreateIpRangeRequestSchema = z.object({
  prefixId: z.string().uuid().describe('Identifier of the parent prefix that will contain the range.'),
  start: z.string().trim().min(1).describe('First IP address in the range (inclusive).'),
  end: z.string().trim().min(1).describe('Last IP address in the range (inclusive).'),
  status: IpRangeStatusSchema.optional().describe('Lifecycle status; defaults to ACTIVE if omitted.'),
  purpose: z.string().trim().optional().describe('Optional free-text purpose for the range (e.g. "DHCP pool").'),
  vrfId: z.string().uuid().nullable().optional().describe('VRF to assign the range to, or null for the global table.'),
  zoneId: z
    .string()
    .uuid()
    .nullable()
    .optional()
    .describe("Zone the range serves; defaults to the parent prefix's zone when omitted."),
  roleId: z.string().uuid().nullable().optional().describe('IPAM role of the range, or null for none.'),
});
export type CreateIpRangeRequest = z.infer<typeof CreateIpRangeRequestSchema>;

export const UpdateIpRangeRequestSchema = z.object({
  start: z.string().trim().min(1).optional().describe('New first IP address in the range; omit to leave unchanged.'),
  end: z.string().trim().min(1).optional().describe('New last IP address in the range; omit to leave unchanged.'),
  status: IpRangeStatusSchema.optional().describe('New lifecycle status; omit to leave unchanged.'),
  purpose: z
    .string()
    .trim()
    .nullable()
    .optional()
    .describe('New purpose, or null to clear it; omit to leave unchanged.'),
  vrfId: z
    .string()
    .uuid()
    .nullable()
    .optional()
    .describe('New VRF assignment, or null for the global table; omit to leave unchanged.'),
  zoneId: z.string().uuid().nullable().optional().describe('New zone, or null to unscope; omit to leave unchanged.'),
  roleId: z
    .string()
    .uuid()
    .nullable()
    .optional()
    .describe('New IPAM role, or null to clear it; omit to leave unchanged.'),
});
export type UpdateIpRangeRequest = z.infer<typeof UpdateIpRangeRequestSchema>;

export const DetectIpRangeOverlapRequestSchema = z.object({
  prefixId: z.string().uuid().describe('Identifier of the parent prefix to check for overlapping ranges within.'),
  start: z.string().trim().min(1).describe('First IP address of the candidate range (inclusive).'),
  end: z.string().trim().min(1).describe('Last IP address of the candidate range (inclusive).'),
  vrfId: z
    .string()
    .uuid()
    .nullable()
    .optional()
    .describe('VRF scope for the overlap check, or null for the global table.'),
  excludeRangeId: z
    .string()
    .uuid()
    .optional()
    .describe('Range to exclude from the check, e.g. the range being edited.'),
});
export type DetectIpRangeOverlapRequest = z.infer<typeof DetectIpRangeOverlapRequestSchema>;

export const IpRangeOverlapResultSchema = z.object({
  hasOverlap: z.boolean().describe('True if the candidate range overlaps an existing range.'),
  conflictingRangeId: z
    .string()
    .uuid()
    .nullable()
    .describe('Identifier of the overlapping range, or null if there is no overlap.'),
  conflictingStart: z
    .string()
    .nullable()
    .describe('Start address of the overlapping range, or null if there is no overlap.'),
  conflictingEnd: z
    .string()
    .nullable()
    .describe('End address of the overlapping range, or null if there is no overlap.'),
});
export type IpRangeOverlapResult = z.infer<typeof IpRangeOverlapResultSchema>;

export const IpamChangelogTableSchema = z
  .enum(IPAM_CHANGELOG_TABLES)
  .describe('IPAM table whose record changed (the Prisma model name, e.g. "Prefix").');

const ChangelogValueSchema = z.unknown().describe('Field value as stored in the snapshot.');

export const IpamChangelogEntrySchema = z.object({
  id: z.string().uuid().describe('Unique identifier of the change-log entry.'),
  tableName: IpamChangelogTableSchema,
  pk: z.string().uuid().describe('Primary key of the record that changed.'),
  action: z
    .enum(CHANGELOG_ACTIONS)
    .describe('What happened to the record: create, update, or delete (archives count as deletes).'),
  actor: UserSummarySchema.nullable().describe('User who made the change, or null for system and device writes.'),
  actorType: EventActorTypeSchema.nullable().describe('Kind of caller that made the change, or null when unrecorded.'),
  changes: z
    .record(z.object({ before: ChangelogValueSchema, after: ChangelogValueSchema }))
    .describe('Changed fields, each with its value before and after the change.'),
  before: z.record(z.unknown()).nullable().describe('Snapshot of the record before the change, or null for a create.'),
  after: z.record(z.unknown()).nullable().describe('Snapshot of the record after the change, or null for a delete.'),
  createdAt: z.coerce.date().describe('Timestamp when the change was recorded.'),
});
export type IpamChangelogEntry = z.infer<typeof IpamChangelogEntrySchema>;

export const IpamChangelogQuerySchema = PaginationQuerySchema.omit({
  filters: true,
}).extend({
  tableName: IpamChangelogTableSchema.optional().describe('Only return change-log entries for this IPAM table.'),
  pk: z.string().uuid().optional().describe('Only return change-log entries for the record with this primary key.'),
});
export type IpamChangelogQuery = z.infer<typeof IpamChangelogQuerySchema>;

export const IpamChangelogListResponseSchema = createPaginatedResponseSchema(IpamChangelogEntrySchema);

// ── DHCP config schemas ────────────────────────────────────────────────

export const DhcpModeSchema = zodEnumFromPrisma(DhcpMode).describe(
  'DHCP serving mode: AUTHORITATIVE (full lease server), PROXY (PXE/boot info only, no address leasing), or OFF (disabled).',
);
export type { DhcpMode };

export const IpxeBuildTargetSchema = zodEnumFromPrisma(IpxeBuildTarget).describe(
  'iPXE boot firmware flavor: IPXE, SNP, or SNPONLY.',
);
export type { IpxeBuildTarget };

// Refused in every mode (edit here only); mode-scoped codes live in PROXY_REFUSED_DHCP_OPTIONS,
// so validate with dhcpOptionRefusal(code, mode), never by membership in this set.
export const RESERVED_DHCP_OPTIONS: Readonly<Record<number, string>> = {
  1: 'subnet mask (auto-derived)',
  3: 'routers (set via gateway)',
  6: 'DNS servers (auto-derived by the zone controller)',
  28: 'broadcast (auto-derived)',
  50: 'requested IP (client option)',
  51: 'lease time (set via dedicated field)',
  52: 'overload (wire encoder)',
  53: 'message type (server-managed)',
  54: 'server identifier (server-managed)',
  55: 'parameter request list (client option)',
  57: 'max message size (client option)',
  58: 'renewal time (derived from lease)',
  59: 'rebinding time (derived from lease)',
  60: 'vendor class identifier (PXE-managed)',
  66: 'TFTP server (auto-derived by the zone controller)',
  67: 'bootfile (set via boot target)',
};

export const RESERVED_DHCP_OPTION_CODES: ReadonlySet<number> = new Set(Object.keys(RESERVED_DHCP_OPTIONS).map(Number));

// The zone controller sends its own 43 in PROXY replies, and never sends an operator 43 to a PXE client.
// OFF and unset modes serve nothing, so they keep a stored 43 rather than refuse or drop it.
export const PROXY_REFUSED_DHCP_OPTIONS: Readonly<Record<number, string>> = {
  43: 'vendor-specific info, which the zone controller manages in PROXY mode',
};

/** Why an operator may not set this option code under this mode, or null when it may. */
export function dhcpOptionRefusal(code: number, dhcpMode: DhcpMode | null): string | null {
  const reserved = RESERVED_DHCP_OPTIONS[code];
  if (reserved !== undefined) return `DHCP option ${code} is ${reserved}`;
  const scoped = PROXY_REFUSED_DHCP_OPTIONS[code];
  if (scoped !== undefined && dhcpMode === 'PROXY') return `DHCP option ${code} is ${scoped}`;
  return null;
}

/** The refusal of the first option this mode does not accept, or null when it accepts them all. */
export function firstDhcpOptionRefusal(
  options: ReadonlyArray<{ code: number }>,
  dhcpMode: DhcpMode | null,
): string | null {
  for (const option of options) {
    const refusal = dhcpOptionRefusal(option.code, dhcpMode);
    if (refusal !== null) return refusal;
  }
  return null;
}

export const Ipv4Schema = z
  .string()
  .regex(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/, 'Must be a valid IPv4 address (e.g. 192.168.1.1)')
  .refine(
    (ip) =>
      ip.split('.').every((octet) => {
        const n = Number.parseInt(octet, 10);
        return n >= 0 && n <= 255 && String(n) === octet;
      }),
    'Each octet must be 0-255 with no leading zeros',
  );

export const DhcpRelayAgentIpSchema = Ipv4Schema.refine(
  (ip) => {
    const [first, second] = ip.split('.').map(Number);
    return (
      ip !== '0.0.0.0' &&
      first !== 127 &&
      !(first === 169 && second === 254) &&
      // >= 224 covers multicast (224/4) AND Class E reserved (240/4, incl. broadcast)
      !(first !== undefined && first >= 224)
    );
  },
  {
    message: 'The DHCP relay agent IP must be a routable unicast IPv4 address',
  },
);

export const DhcpOptionSchema = z.object({
  code: z
    .number()
    .int()
    .min(1)
    .max(254)
    .describe('DHCP option code (1-254). Reserved/auto-managed codes are rejected at the service layer.'),
  value: z
    .string()
    .min(1)
    // Not an exact wire bound — RFC1035_NAME (opt 119) can encode >255 bytes from <=255 chars; the
    // The zone controller checks the ENCODED byte length and skips oversize options (dhcp-atom-mapper).
    .max(255)
    .describe(
      'Option value in the DHCP_OPTIONS grammar: IPv4 addresses, colon-separated hex bytes (aa:bb), ' +
        'decimal integers with optional width suffix (42i, 255b), or a plain string.',
    ),
  force: z
    .boolean()
    .optional()
    .describe(
      "Send the option even when the client's parameter request list (option 55) omits it. Absent or false " +
        'sends it only to a client that lists it, or that sends no option 55 at all.',
    ),
});
export type DhcpOption = z.infer<typeof DhcpOptionSchema>;

// Canonical 6-octet lowercase colon-hex MAC (e.g. "aa:bb:cc:dd:ee:ff") — shared by the DHCP proxy
// allowlist and the derived reservation MAC so the two can't drift.

export const PrefixDhcpConfigSchema = z.object({
  dhcpMode: DhcpModeSchema.nullable().describe(
    'DHCP serving mode for this prefix. AUTHORITATIVE serves full leases; PROXY serves PXE boot only; ' +
      'OFF disables DHCP. Null means DHCP is not configured.',
  ),
  dhcpLeaseTtlSeconds: z
    .number()
    .int()
    .min(120)
    // ~68 years is ample for a DHCP lease, so the column width is the only bound worth stating.
    .max(INT4_MAX)
    .nullable()
    .describe(
      'Lease duration in seconds (120 to 2147483647). Null uses the code default (600). ' +
        'Renewal (T1) and rebind (T2) timers derive from this at render time.',
    ),
  ipxeBuildTarget: IpxeBuildTargetSchema.describe(
    'PXE boot firmware flavor for this prefix. IPXE is the standard iPXE ROM; SNP and SNPONLY are ' +
      'UEFI SNP variants. Always set; new prefixes default to IPXE.',
  ),
  dhcpOptions: z
    .array(DhcpOptionSchema)
    // A DHCP packet's option space is finite; 32 keeps the rendered packet encodable.
    .max(32)
    // The wire packet carries a single TLV per code; the server rejects duplicates too.
    .refine((opts) => new Set(opts.map((o) => o.code)).size === opts.length, {
      message: 'Duplicate DHCP option codes are not allowed',
    })
    .describe(
      'Custom DHCP options beyond the auto-managed ones (routers, DNS, lease, TFTP). ' +
        'Each entry is {code, value, force?}. Reserved/auto-managed codes are rejected server-side; mode-scoped ' +
        'codes such as 43 are refused in PROXY mode.',
    ),
  dhcpProxyAllowedMacs: z
    .array(z.string().regex(CANONICAL_MAC_REGEX, 'must be a lowercase colon-hex MAC (e.g. "aa:bb:cc:dd:ee:ff")'))
    .max(1024)
    .refine((macs) => new Set(macs).size === macs.length, {
      message: 'Duplicate MAC addresses are not allowed',
    })
    // No default: a full-replace update that omits this field must fail validation (fail-closed),
    // consistent with the sibling dhcpOptions array — never silently clear stored MACs.
    .describe(
      'Operator-added client MACs allowed to PXE-boot while dhcpMode is PROXY, on top of this ' +
        "prefix's known devices (which are always allowed). Empty = only known devices boot. " +
        'Ignored for AUTHORITATIVE/OFF.',
    ),
  dhcpProxyPeerAuthoritative: z
    .boolean()
    .describe(
      'Declares that an external authoritative DHCP server owns this segment while dhcpMode is PROXY, ' +
        "silencing the zone controller's no-lease-authority warning. Ignored for AUTHORITATIVE/OFF.",
    ),
  dhcpRelayAgentIp: DhcpRelayAgentIpSchema.nullable().describe(
    'IPv4 address of the DHCP relay agent for this prefix. Null means that the prefix does not use a relay agent.',
  ),
  gatewayIp: Ipv4Schema.nullable().describe(
    "The prefix's default gateway (DHCP option 3 / routers), as an IPv4 address. On read it is the prefix's " +
      'current gateway resolved from the Gateway table; on write a value sets or replaces it and null clears it. ' +
      'Backed by the Gateway table, not a prefix column.',
  ),
});
export type PrefixDhcpConfig = z.infer<typeof PrefixDhcpConfigSchema>;

// Full replace for the DHCP fields, except the gateway: omit gatewayIp to leave the prefix's gateway
// unchanged, send null to clear it, or a value to set it. (The read shape always returns gatewayIp.)
export const UpdatePrefixDhcpConfigSchema = PrefixDhcpConfigSchema.extend({
  gatewayIp: Ipv4Schema.nullable()
    .optional()
    .describe(
      'Set or replace the prefix gateway (DHCP option 3) in AUTHORITATIVE mode; null clears it; omit ' +
        'to leave it unchanged. Ignored for non-AUTHORITATIVE modes.',
    ),
});
export type UpdatePrefixDhcpConfig = z.infer<typeof UpdatePrefixDhcpConfigSchema>;

export const DhcpLeaseSchema = z.object({
  ip: Ipv4Schema.describe('Leased IPv4 address (the per-lease Redis key suffix).'),
  mac: z
    // Mirrors the zone controller lease store's LEASE_MAC_RE (dhcp.config.ts) so a valid zone-controller-emitted
    // lease never fails hub validation; enforces the lowercase colon-hex the description promises.
    .string()
    .regex(/^[0-9a-f]{2}(:[0-9a-f]{2}){0,15}$/, 'must be lowercase colon-hex (e.g. "aa:bb:cc:dd:ee:ff")')
    .describe('Client hardware address, lowercase colon-hex.'),
  hostname: z
    // Mirror the zone controller lease-record schema (lease-record.schema.ts): a single legal DNS label or
    // null — never an empty string — so the hub can't surface a lease the zone controller would reject.
    .string()
    .min(1)
    .max(63)
    .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/, 'must be a single legal DNS label (lowercase, internal hyphens only)')
    .nullable()
    .describe('Hostname the client reported (DHCP option 12) as one DNS label, or null if none.'),
  expiresAt: z.number().int().min(0).describe('Absolute lease expiry as a Unix timestamp in seconds.'),
});
export type DhcpLease = z.infer<typeof DhcpLeaseSchema>;

// Read-only DHCP reservation derived from a device interface's IP within a prefix (same JOIN as the atom
// builder), plus deviceId/interfaceId for UI link-through. Not persisted or editable here.
export const DhcpReservationSchema = z.object({
  mac: z
    // Lowercase colon-hex, exactly 6 octets — matches the atom builder's CANONICAL_MAC_RE ({5} repeats)
    // and the zone controller's reservation dedup, so a non-48-bit MAC is dropped before it reaches the wire.
    .string()
    .regex(CANONICAL_MAC_REGEX, 'must be a 6-octet lowercase colon-hex MAC (e.g. "aa:bb:cc:dd:ee:ff")')
    .describe('Interface hardware address the reservation is keyed on, lowercase colon-hex (6 octets).'),
  ip: Ipv4Schema.describe('Reserved IPv4 host address (the interface IP that becomes the DHCP reservation).'),
  hostname: z
    .string()
    // Display device name (link-to-manage), not a wire value — not DNS-label-validated. `.catch(null)` degrades
    // an over-long name to null rather than dropping the reservation; loose charset keeps legit names (spaces, uppercase).
    .max(255)
    .nullable()
    .catch(null)
    .describe('Device name offered as the reservation hostname (display only), or null when absent or over-long.'),
  ipxeBuildTarget: IpxeBuildTargetSchema.nullable().describe(
    'Per-device iPXE firmware override (Server.ipxeBuildTarget); null means inherit the prefix/system default.',
  ),
  deviceId: z.string().uuid().describe('Owning device UUID — used to link through to device management.'),
  interfaceId: z.string().uuid().describe('Interface UUID bearing the reserved IP — used for the link-to-manage.'),
});
export type DhcpReservation = z.infer<typeof DhcpReservationSchema>;

// Max DNS servers advertisable in DHCP option 6: the option value is length-prefixed to 255 bytes
// on the wire (RFC 2132), and each IPv4 address is 4 bytes → 255 / 4 = 63.
export const MAX_DHCP_DNS_SERVERS = 63;

// Read-only resolved serving addresses for a prefix (next-server + DNS), derived from the VRRP VIP or the
// zone controller NIC IPs in the prefix. Computed on demand from IPAM data (not persisted) for the zone-DHCP UI.
export const PrefixDhcpServingSchema = z.object({
  nextServer: Ipv4Schema.nullable().describe(
    'Candidate IPv4 next-server (TFTP boot) derived from the VRRP VIP or the first zone controller NIC in the ' +
      'prefix, or null if none could be derived. Advisory only: the zone controller advertises a next-server on the wire only when PXE ' +
      'is configured (an iPXE build target or explicit next-server), so this address may be shown even when TFTP ' +
      'is not actually served.',
  ),
  dnsServers: z
    .array(Ipv4Schema)
    .max(MAX_DHCP_DNS_SERVERS)
    .describe(
      'Candidate IPv4 DNS servers derived from IPAM (the VRRP VIP, or the local zone controller plus HA peers in ' +
        'the prefix), ordered deterministically by address. Advisory only: the zone controller advertises itself as DNS only ' +
        'when no explicit DNS servers are configured for the prefix, so the on-wire set may differ.',
    ),
});
export type PrefixDhcpServing = z.infer<typeof PrefixDhcpServingSchema>;

// Both enums derive from the boot-code registry in @repo/utils, so a code the zone controller does not
// register cannot reach the wire and no parity test is needed.
export const BootReadinessSeveritySchema = z
  .enum(BOOT_SEVERITIES)
  .describe('Finding severity from the boot-code registry: error blocks a boot, warn and info do not.');
export type BootReadinessSeverity = z.infer<typeof BootReadinessSeveritySchema>;

export const PrefixBootReadinessFindingSchema = z.object({
  code: z
    .enum(BOOT_CODE_LIST)
    .describe(
      'Boot diagnostic code (e.g. "PXE-102"), the same vocabulary the zone controller readiness route reports.',
    ),
  severity: BootReadinessSeveritySchema.describe('Severity this code carries in the boot-code registry.'),
  message: z
    .string()
    .min(1)
    .describe('Operator-facing sentence naming the field that is wrong and the setting that fixes it.'),
});
export type PrefixBootReadinessFinding = z.infer<typeof PrefixBootReadinessFindingSchema>;

export const PrefixBootReadinessQuerySchema = z.object({
  mac: z
    .string()
    .regex(CANONICAL_MAC_REGEX, 'must be a lowercase colon-hex MAC (e.g. "aa:bb:cc:dd:ee:ff")')
    .describe(
      'PXE MAC to check against this prefix, lowercase colon-hex (6 octets) — the same canonical form the ' +
        'proxy allowlist stores, so the two compare without normalization.',
    ),
  bmcAddress: Ipv4Schema.optional().describe(
    "The machine's BMC IPv4 address. Supplied, the identity check reports whether one hub device owns both " +
      'this address and the PXE MAC; omitted, that check is not run.',
  ),
});
export type PrefixBootReadinessQuery = z.infer<typeof PrefixBootReadinessQuerySchema>;

export const PrefixBootReadinessSchema = z.object({
  findings: z
    .array(PrefixBootReadinessFindingSchema)
    .describe(
      'Every readiness check the hub can answer from its own data that this prefix and MAC fail, ordered by ' +
        'code. Empty means nothing in hub data blocks a network boot — the zone controller answers the rest.',
    ),
});
export type PrefixBootReadiness = z.infer<typeof PrefixBootReadinessSchema>;
