import {
  ZoneAddressType,
  ZoneApprovalState,
  ZoneContactType,
  ZoneEastWestNetworkType,
  ZoneInfinibandPartitionManager,
  ZoneNetworkType,
} from '@repo/database/enums';
import { z } from 'zod';
import { DhcpModeSchema, IpamRoleSchema } from './ipam';
import { PaginationQuerySchema } from './pagination';
import { PERSON_NAME_RULES, rejectDisallowedPersonName } from './person-name';
import { zodEnumFromPrisma } from './prisma-enum';
import {
  ColocationSummarySchema,
  DeviceRoleCountSchema,
  FacilitySummarySchema,
  OrganizationSummarySchema,
  RegionSummarySchema,
} from './summaries';

export const E164PhoneSchema = z
  .string()
  .regex(/^\+[1-9]\d{1,14}$/, 'Phone must be in E.164 format (e.g., +12125551234)')
  .describe('Phone number in E.164 international format');

export const ZoneAddressSchema = z.object({
  id: z.string().describe('Unique identifier for the address'),
  formattedAddress: z.string().describe('Full display address from autocomplete'),
  addressLineOne: z.string().describe('Street address'),
  addressLineTwo: z.string().nullable().describe('Suite, unit, floor'),
  city: z.string().describe('City or locality'),
  stateOrProvince: z.string().nullable().describe('State, province, or region (null for countries without)'),
  postalCode: z.string().nullable().describe('Postal or ZIP code (null for countries without)'),
  country: z.string().nullable().describe('Country display name (null for manually entered addresses)'),
  countryCode: z.string().describe('ISO 3166-1 alpha-2 country code'),
  latitude: z.number().min(-90).max(90).nullable().describe('Geographic latitude (null when not geocoded)'),
  longitude: z.number().min(-180).max(180).nullable().describe('Geographic longitude (null when not geocoded)'),
  timezone: z.string().describe('IANA timezone identifier'),
});

export type ZoneAddress = z.infer<typeof ZoneAddressSchema>;

export const ZoneAddressPersistenceSchema = ZoneAddressSchema.extend({
  type: zodEnumFromPrisma(ZoneAddressType).describe('Address role for the zone'),
});

export type ZoneAddressPersistence = z.infer<typeof ZoneAddressPersistenceSchema>;

export function toZoneAddress({ type: _, ...address }: ZoneAddressPersistence): ZoneAddress {
  return address;
}

export const ZoneContactTypeSchema = zodEnumFromPrisma(ZoneContactType).describe('Role category of the contact');
export type { ZoneContactType };

export const ZoneNetworkTypeSchema = zodEnumFromPrisma(ZoneNetworkType);
export type { ZoneNetworkType };

export const ZoneEastWestNetworkTypeSchema = zodEnumFromPrisma(ZoneEastWestNetworkType);
export type { ZoneEastWestNetworkType };

export const EAST_WEST_FABRIC_LABELS: Record<ZoneEastWestNetworkType, string> = {
  ROCE: 'RoCE',
  ETHERNET: 'Ethernet',
  INFINIBAND: 'InfiniBand',
};

export const ZoneInfinibandPartitionManagerSchema = zodEnumFromPrisma(ZoneInfinibandPartitionManager);

export const INFINIBAND_PARTITION_MANAGER_LABELS: Record<ZoneInfinibandPartitionManager, string> = {
  NETRIS: 'Netris',
  BROKKR: 'Brokkr UFM',
};

export type { ZoneInfinibandPartitionManager };

export const ZoneContactSchema = z.object({
  id: z.string().describe('Unique identifier for the contact'),
  name: z.string().describe('Full name of the contact'),
  title: z.string().describe('Job title or role of the contact'),
  email: z.string().describe('Email address for the contact'),
  phone: z.string().describe('Phone number in E.164 format'),
  contactType: ZoneContactTypeSchema.describe('Role category of the contact'),
  isShippingContact: z.boolean().describe('Whether this contact handles shipping logistics'),
  createdAt: z.coerce.date().describe('Timestamp when the contact was created'),
  updatedAt: z.coerce.date().describe('Timestamp when the contact was last updated'),
});

export type ZoneContact = z.infer<typeof ZoneContactSchema>;

export const ZoneControllerSchema = z.object({
  id: z.string().describe('Device UUID of the zone controller'),
  name: z.string().describe('Display name of the zone controller device'),
  online: z
    .boolean()
    .describe('Whether the zone controller is reporting live right now (recent Redis heartbeat); derived at read time'),
  is_leader: z.boolean().describe('Whether this zone controller currently holds zone leadership'),
});

export type ZoneController = z.infer<typeof ZoneControllerSchema>;

/** @deprecated Use `ZoneControllerSchema`. */
export const ZoneBridgeSchema = ZoneControllerSchema;
/** @deprecated Use `ZoneController`. */
export type ZoneBridge = ZoneController;

export const ZoneApprovalStateSchema = zodEnumFromPrisma(ZoneApprovalState);
export type { ZoneApprovalState };

export const ZoneSchema = z.object({
  id: z.string().describe('Unique identifier for the zone'),
  name: z.string().describe('Display name of the zone'),
  organizationId: z.string().describe('ID of the organization that owns this zone'),
  // Every zone read must load the organization relation; the hub api's loose null checks won't flag a missing one.
  organization: OrganizationSummarySchema.describe('Organization that owns this zone'),
  region: RegionSummarySchema.nullable().describe('Region the zone belongs to; null when unassigned'),
  colocation: ColocationSummarySchema.extend({
    facility: FacilitySummarySchema.nullable().describe('Facility the colocation sits in; null when unset'),
  })
    .nullable()
    .describe('Colocation the zone is attached to, with its facility; null when unattached'),
  primaryAddress: ZoneAddressSchema.nullable().describe('Primary physical address of the zone'),
  shippingAddress: ZoneAddressSchema.nullable().describe('Shipping address for the zone'),
  approvalState: ZoneApprovalStateSchema.describe(
    'Approval state of the zone: PENDING until staff approve it, APPROVED after',
  ),
  bridges: z.array(ZoneControllerSchema).describe('Zone controller devices assigned to this zone'),
  createdAt: z.coerce.date().describe('Timestamp when the zone was created'),
  updatedAt: z.coerce.date().describe('Timestamp when the zone was last updated'),
});

export type Zone = z.infer<typeof ZoneSchema>;

export const ZoneListItemSchema = z.object({
  id: z.string().describe('Unique identifier for the zone'),
  name: z.string().describe('Display name of the zone'),
  organizationId: z.string().describe('ID of the organization that owns this zone'),
  region: RegionSummarySchema.nullable().describe('Region the zone belongs to; null when unassigned'),
  primaryAddress: ZoneAddressSchema.nullable().describe('Primary physical address of the zone'),
  contactCount: z.number().describe('Number of active contacts for this zone'),
  deviceCount: z.number().int().nonnegative().describe('Live devices in the zone'),
  rackCount: z.number().int().nonnegative().describe('Racks in the zone'),
  approvalState: ZoneApprovalStateSchema.describe(
    'Approval state of the zone: PENDING until staff approve it, APPROVED after',
  ),
  createdAt: z.coerce.date().describe('Timestamp when the zone was created'),
});

export type ZoneListItem = z.infer<typeof ZoneListItemSchema>;

export const ZoneListQuerySchema = PaginationQuerySchema.extend({
  regionId: z.string().uuid().optional().describe('Only zones assigned to this region'),
  colocationId: z.string().uuid().optional().describe('Only zones attached to this colocation'),
});

export type ZoneListQuery = z.infer<typeof ZoneListQuerySchema>;

export const ZoneInventorySchema = z.object({
  devicesByRole: z
    .array(DeviceRoleCountSchema)
    .describe('Live devices in the zone counted per role, in role order; roles with none are omitted'),
  unrackedByRole: z
    .array(DeviceRoleCountSchema)
    .describe('Live devices in the zone that sit in no rack, counted per role'),
  racks: z.number().int().describe('Racks in the zone'),
  cables: z.number().int().describe('Cables with at least one end on a device in the zone'),
  interfaces: z.number().int().describe('Live interfaces on devices in the zone'),
  prefixes: z.number().int().describe('Prefixes scoped to the zone'),
  vlans: z.number().int().describe('VLANs scoped to the zone'),
  ipRanges: z.number().int().describe('IP ranges scoped to the zone'),
  circuits: z.number().int().describe('Circuits with a termination in the zone'),
  bgpSessions: z.number().int().describe('BGP sessions on devices in the zone'),
  clusters: z.number().int().describe('Live clusters in the zone'),
});

export type ZoneInventory = z.infer<typeof ZoneInventorySchema>;

// Intl.supportedValuesOf omits these valid ids, and a browser on a UTC clock resolves its zone to 'UTC'
const UTC_TIMEZONES = ['UTC', 'Etc/UTC', 'GMT', 'Etc/GMT'];
const IANA_TIMEZONES = new Set([...Intl.supportedValuesOf('timeZone'), ...UTC_TIMEZONES]);
const regionDisplayNames = new Intl.DisplayNames(['en'], { type: 'region' });

// zod 3 still runs a refine after the regex check fails, and Intl throws a RangeError on a malformed code
function isKnownRegionCode(code: string): boolean {
  try {
    return regionDisplayNames.of(code) !== code;
  } catch (error) {
    if (error instanceof RangeError) return false;
    throw error;
  }
}

export const AddressInputSchema = z.object({
  addressLineOne: z.string().min(1, 'Address is required').describe('Street address'),
  addressLineTwo: z.string().optional().describe('Suite, unit, floor'),
  city: z.string().min(1, 'City is required').describe('City or locality'),
  stateOrProvince: z.string().optional().describe('State, province, or region'),
  postalCode: z.string().optional().describe('Postal or ZIP code'),
  countryCode: z
    .string()
    .regex(/^[A-Z]{2}$/, 'Must be an uppercase ISO 3166-1 alpha-2 code')
    .refine(isKnownRegionCode, 'Unknown ISO 3166-1 country code')
    .describe('ISO 3166-1 alpha-2 country code'),
  latitude: z.number().min(-90).max(90).finite().describe('Geographic latitude'),
  longitude: z.number().min(-180).max(180).finite().describe('Geographic longitude'),
  timezone: z
    .string()
    .refine((tz) => IANA_TIMEZONES.has(tz), 'Must be a valid IANA timezone identifier')
    .describe('IANA timezone identifier'),
});

export type AddressInput = z.infer<typeof AddressInputSchema>;

export const ContactInputSchema = z.object({
  name: z
    .string()
    .min(1, 'Name is required')
    .superRefine(rejectDisallowedPersonName('Name'))
    .describe(`Full name of the contact. ${PERSON_NAME_RULES}`),
  title: z
    .string()
    .min(1, 'Title is required')
    .superRefine(rejectDisallowedPersonName('Title'))
    .describe(`Job title or role of the contact. ${PERSON_NAME_RULES}`),
  email: z.string().email('Invalid email address').describe('Email address for the contact'),
  phone: E164PhoneSchema.describe('Phone number in E.164 format'),
  contactType: ZoneContactTypeSchema.describe('Role category of the contact'),
  isShippingContact: z.boolean().default(false).describe('Whether this contact handles shipping logistics'),
});

export type ContactInput = z.infer<typeof ContactInputSchema>;

export const ExistingOrganizationContactAssignmentSchema = z.object({
  existingContactId: z
    .string()
    .uuid()
    .describe(
      'Id of an organization contact to copy onto the new zone. The organization directory row is left in place.',
    ),
  contactType: ZoneContactTypeSchema.describe('Role category of the contact on this zone'),
  isShippingContact: z.boolean().default(false).describe('Whether this contact handles shipping logistics'),
  title: z
    .string()
    .trim()
    .min(1, 'Title override cannot be empty')
    .superRefine(rejectDisallowedPersonName('Title'))
    .optional()
    .describe(`Job title, required only when the organization contact has none. ${PERSON_NAME_RULES}`),
  phone: E164PhoneSchema.optional().describe('Phone in E.164, required only when the organization contact has none'),
});

export type ExistingOrganizationContactAssignment = z.infer<typeof ExistingOrganizationContactAssignmentSchema>;

export const CreateZoneContactSchema = z.union([ContactInputSchema, ExistingOrganizationContactAssignmentSchema]);

export type CreateZoneContact = z.infer<typeof CreateZoneContactSchema>;

export const ZoneNameSchema = z
  .string()
  .trim()
  .min(1, 'Zone name is required')
  .max(100, 'Zone name must be at most 100 characters')
  .describe('Zone name, 1–100 characters once surrounding whitespace is trimmed');

export const CreateZoneRequestSchema = z.object({
  name: ZoneNameSchema.describe('Name for the new zone (1–100 characters, trimmed)'),
  primaryAddress: AddressInputSchema.describe('Primary physical address of the zone'),
  shippingAddress: AddressInputSchema.optional().describe('Optional separate shipping address for the zone'),
  contacts: z
    .array(CreateZoneContactSchema)
    .min(1, 'At least one contact is required')
    .describe(
      'Contacts for the zone. Each entry is a new person, or a copy of a contact that already belongs to the organization',
    ),
});

export type CreateZoneRequest = z.infer<typeof CreateZoneRequestSchema>;

export const ZoneRedisCredentialSchema = z.object({
  username: z.string().describe('Redis ACL username for this zone (brokkr-spoke-<zoneId>)'),
  password: z.string().describe('Redis ACL password — shown exactly once, never retrievable afterwards'),
});

export type ZoneRedisCredential = z.infer<typeof ZoneRedisCredentialSchema>;

/** `error` on the rotate 503 when the hub runs without Redis ACL management, so clients can tell it from a transient outage 503. */
export const REDIS_ACL_MANAGEMENT_DISABLED_ERROR = 'RedisAclManagementDisabled';

export const CreateZoneResponseSchema = z.object({
  id: z.string().describe('Unique identifier of the newly created zone'),
  name: z.string().describe('Name of the newly created zone'),
  approvalState: ZoneApprovalStateSchema.describe(
    'Approval state of the zone: PENDING until staff approve it, APPROVED after',
  ),
});

export type CreateZoneResponse = z.infer<typeof CreateZoneResponseSchema>;

export const UpdateZoneNameSchema = z.object({
  name: ZoneNameSchema.describe('Updated name for the zone (1–100 characters, trimmed)'),
});

export type UpdateZoneName = z.infer<typeof UpdateZoneNameSchema>;

export const UpdatePrimaryAddressSchema = AddressInputSchema;

export type UpdatePrimaryAddress = z.infer<typeof UpdatePrimaryAddressSchema>;

export const UpdateShippingAddressSchema = AddressInputSchema;

export type UpdateShippingAddress = z.infer<typeof UpdateShippingAddressSchema>;

export const ZoneDhcpPrefixSummarySchema = z.object({
  prefixId: z.string().uuid().describe('Prefix UUID'),
  cidr: z.string().describe('CIDR notation of the prefix (e.g. 10.0.0.0/24)'),
  role: IpamRoleSchema.nullable().describe('IPAM role assigned to the prefix (e.g. PRIMARY, MANAGEMENT, NAT)'),
  dhcpMode: DhcpModeSchema.nullable().describe(
    'Current DHCP serving mode for the prefix, or null when DHCP is not configured',
  ),
  dhcpEligible: z
    .boolean()
    .describe(
      'Whether this prefix is eligible for DHCP serving (true when the prefix is IPv4, has a zone, and role is not NAT)',
    ),
});

export type ZoneDhcpPrefixSummary = z.infer<typeof ZoneDhcpPrefixSummarySchema>;

export const ZoneVrrpPrefixSummarySchema = z.object({
  prefixId: z.string().uuid().describe('Prefix UUID'),
  cidr: z.string().describe('CIDR notation of the prefix (e.g. 10.0.0.0/24)'),
  role: IpamRoleSchema.nullable().describe('IPAM role assigned to the prefix (e.g. PRIMARY, MANAGEMENT, NAT)'),
  vip: z
    .string()
    .nullable()
    .describe(
      'VIP address in host/mask form (e.g. 10.0.0.1/24), or null when VIP address resolution fails (e.g. soft-deleted IpAddress with stale vrrpVipId)',
    ),
  ifaceByBridge: z
    .record(z.string(), z.string())
    .describe(
      'Map of zone controller device name to the NIC name the VIP binds on (empty object when no bindings exist)',
    ),
});

export type ZoneVrrpPrefixSummary = z.infer<typeof ZoneVrrpPrefixSummarySchema>;
