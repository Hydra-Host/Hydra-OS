export { CreateZoneRequestSchema, ZoneSchema, type CreateZoneRequest, type Zone } from './zones';

export { InterfaceSchema, type Interface } from './interface';

export {
  BridgeResponseSchema,
  BridgeTypeEnum,
  BridgesQuerySchema,
  ZoneControllerResponseSchema,
  ZoneControllerTypeEnum,
  ZoneControllersQuerySchema,
  type BridgeResponse,
  type BridgeType,
  type BridgesQuery,
  type ZoneControllerResponse,
  type ZoneControllerType,
  type ZoneControllersQuery,
} from './dcim-zctrls';

export {
  CommissionServerRequestSchema as CommissionDcimDeviceRequestSchema,
  CommissionServerRequestSchema,
  CreateReservationInviteRequestSchema as CreateDcimReservationInviteRequestSchema,
  CreateReservationInviteRequestSchema,
  ServerSchema as DcimDeviceSchema,
  ServerUpdateResponseSchema as DcimDeviceUpdateResponseSchema,
  ServersQuerySchema as DcimDevicesQuerySchema,
  ReservationBaremetalInviteSchema as DcimReservationBaremetalInviteSchema,
  EditReservationInviteRequestSchema as EditDcimReservationInviteRequestSchema,
  EditReservationInviteRequestSchema,
  ProvisionServerRequestSchema as ProvisionDcimDeviceRequestSchema,
  ProvisionServerRequestSchema,
  ReservationBaremetalInviteSchema,
  ServerSchema,
  ServerUpdateResponseSchema,
  ServersQuerySchema,
  UpdateServerInfoRequestSchema as UpdateDcimDeviceInfoRequestSchema,
  UpdateListingRequestSchema as UpdateDcimListingRequestSchema,
  UpdateNicknameRequestSchema as UpdateDcimNicknameRequestSchema,
  UpdateListingRequestSchema,
  UpdateNicknameRequestSchema,
  UpdateServerInfoRequestSchema,
  type CommissionServerRequest as CommissionDcimDeviceRequest,
  type CommissionServerRequest,
  type CreateReservationInviteRequest as CreateDcimReservationInviteRequest,
  type CreateReservationInviteRequest,
  type Server as DcimDevice,
  type ServerUpdateResponse as DcimDeviceUpdateResponse,
  type ServersQuery as DcimDevicesQuery,
  type ReservationBaremetalInvite as DcimReservationBaremetalInvite,
  type EditReservationInviteRequest as EditDcimReservationInviteRequest,
  type EditReservationInviteRequest,
  type ProvisionServerRequest as ProvisionDcimDeviceRequest,
  type ProvisionServerRequest,
  type ReservationBaremetalInvite,
  type Server,
  type ServerUpdateResponse,
  type ServersQuery,
  type UpdateServerInfoRequest as UpdateDcimDeviceInfoRequest,
  type UpdateListingRequest as UpdateDcimListingRequest,
  type UpdateNicknameRequest as UpdateDcimNicknameRequest,
  type UpdateListingRequest,
  type UpdateNicknameRequest,
  type UpdateServerInfoRequest,
} from './baremetal';

import {
  CableLengthUnit,
  CableSide,
  CableStatus,
  CableTerminationType,
  CableType,
  CircuitTerminationSide,
  ConsolePortType,
  FeedLegPhase,
  InterfaceLinkType,
  InterfaceMode,
  InterfaceType,
  PortType,
  PowerOutletType,
  PowerPortType,
  RackFace,
  RackStatus,
} from '@repo/database/enums';
import { CABLE_PORT_SLUGS } from '@repo/utils';
import { z } from 'zod';
import { BooleanQueryParamSchema, INT4_MAX } from './common';
import { IpStatusSchema } from './ipam';
import { PaginationQuerySchema, createPaginatedResponseSchema } from './pagination';
import { zodEnumFromPrisma } from './prisma-enum';
import {
  CableSummarySchema,
  CircuitSummarySchema,
  DeviceModelSummarySchema,
  DeviceRoleSchema,
  DeviceRoleSummarySchema,
  FrontPortSummarySchema,
  InterfaceSummarySchema,
  IpAddressSummarySchema,
  OrganizationSummarySchema,
  RackNameSummarySchema,
  RackRoleSummarySchema,
  RackSummarySchema,
  RearPortSummarySchema,
  RegionSummarySchema,
  TagSummarySchema,
  VrfSummarySchema,
  ZoneSummarySchema,
} from './summaries';
import { TagIdFilterSchema } from './tags';

export const DcimInterfaceTypeSchema = zodEnumFromPrisma(InterfaceType);
export type DcimInterfaceType = z.infer<typeof DcimInterfaceTypeSchema>;

export const DcimInterfaceLinkTypeSchema = zodEnumFromPrisma(InterfaceLinkType);
export type DcimInterfaceLinkType = z.infer<typeof DcimInterfaceLinkTypeSchema>;

export const DcimInterfaceModeSchema = zodEnumFromPrisma(InterfaceMode);
export type DcimInterfaceMode = z.infer<typeof DcimInterfaceModeSchema>;

export const DcimRackStatusSchema = zodEnumFromPrisma(RackStatus);
export type DcimRackStatus = z.infer<typeof DcimRackStatusSchema>;

export const DcimCableTypeSchema = zodEnumFromPrisma(CableType);
export type DcimCableType = z.infer<typeof DcimCableTypeSchema>;

export const DcimCableStatusSchema = zodEnumFromPrisma(CableStatus);
export type DcimCableStatus = z.infer<typeof DcimCableStatusSchema>;

export const DcimCableLengthUnitSchema = zodEnumFromPrisma(CableLengthUnit);
export type DcimCableLengthUnit = z.infer<typeof DcimCableLengthUnitSchema>;

export const DcimCableTerminationTypeSchema = zodEnumFromPrisma(CableTerminationType);
export type DcimCableTerminationType = z.infer<typeof DcimCableTerminationTypeSchema>;

export const DcimCableTerminationInputSchema = z.object({
  type: DcimCableTerminationTypeSchema.describe('Kind of port this cable end connects to'),
  id: z.string().uuid().describe('UUID of the port this cable end connects to'),
});
export type DcimCableTerminationInput = z.infer<typeof DcimCableTerminationInputSchema>;

export const ConnectionPathStatusSchema = z.enum(['complete', 'farEndMissing', 'notCabled']);
export type ConnectionPathStatus = z.infer<typeof ConnectionPathStatusSchema>;

export const ConnectionCableSchema = CableSummarySchema.extend({
  status: DcimCableStatusSchema.describe('Cable status (connected, planned, decommissioning)'),
});
export type ConnectionCable = z.infer<typeof ConnectionCableSchema>;

/** The circuit side a cable end lands on when it is a circuit termination rather than a device port. */
export const CableEndCircuitSchema = CircuitSummarySchema.extend({
  termSide: zodEnumFromPrisma(CircuitTerminationSide).describe('Circuit side (A or Z) the cable lands on'),
}).strict();
export type CableEndCircuit = z.infer<typeof CableEndCircuitSchema>;

export const ConnectedPduSchema = z
  .object({
    switchable: z
      .boolean()
      .nullable()
      .describe('Whether the PDU has a web UI that manages its outlets; null = unknown'),
    primaryIp4: IpAddressSummarySchema.nullable().describe('Primary IPv4 of the PDU, or null when unset'),
  })
  .strict();
export type ConnectedPdu = z.infer<typeof ConnectedPduSchema>;

/** Far-end fields both the hub and the admin contract read from the one far-end serializer; each adds its own `device`. */
export const connectedEndpointFields = {
  cable: ConnectionCableSchema.describe('Cable joining this port to the far end'),
  port: z
    .object({
      id: z.string().uuid().describe('Far-end port UUID'),
      name: z.string().describe('Far-end port name'),
      type: DcimCableTerminationTypeSchema.describe('Far-end port kind'),
    })
    .strict()
    .describe('Port on the other side of the cable'),
  circuit: CableEndCircuitSchema.nullable().describe('Circuit side the far end lands on; null for a device port'),
  pdu: ConnectedPduSchema.optional().describe('Set only when the far end is an outlet on a PDU'),
};

// The direct far end of a port's cable; the path through patch panels is the cable trace.
export const ConnectedEndpointSchema = z
  .object({
    ...connectedEndpointFields,
    device: DeviceRoleSummarySchema.nullable().describe('Device that hosts the far-end port; null for a circuit side'),
  })
  .strict();
export type ConnectedEndpoint = z.infer<typeof ConnectedEndpointSchema>;

export const connectionFields = {
  cable: ConnectionCableSchema.nullable().describe('Cable terminated on this port, or null when not cabled'),
  connectedEndpoint: ConnectedEndpointSchema.nullable().describe(
    'Far end of the cable, or null when not cabled or when the cable has no other termination',
  ),
  pathStatus: ConnectionPathStatusSchema.describe(
    'complete: both cable ends exist; farEndMissing: only this end; notCabled: no cable',
  ),
  occupied: z.boolean().describe('Whether the port is taken: it has a cable, or the interface is marked connected'),
};
export const ConnectionSchema = z.object(connectionFields);
export type Connection = z.infer<typeof ConnectionSchema>;

/** List filters every port kind shares; `cabled`, `connected` and `occupied` filter on the port's cabled state. */
export const portListFilterFields = {
  deviceId: z.string().uuid().optional().describe('Filter by device UUID'),
  zoneId: z.string().uuid().optional().describe('Filter by the zone of the parent device'),
  rackId: z.string().uuid().optional().describe('Filter by the rack the parent device is mounted in'),
  deviceRole: DeviceRoleSchema.optional().describe('Filter by the role of the parent device'),
  cabled: BooleanQueryParamSchema.optional().describe('Filter by whether a cable is attached'),
  connected: BooleanQueryParamSchema.optional().describe('Filter by whether the cable reaches a far-end port'),
  occupied: BooleanQueryParamSchema.optional().describe('Filter by whether the port is cabled or marked connected'),
  tagId: TagIdFilterSchema,
};

export const DcimConsolePortTypeSchema = zodEnumFromPrisma(ConsolePortType);
export type DcimConsolePortType = z.infer<typeof DcimConsolePortTypeSchema>;

export const DcimPowerPortTypeSchema = zodEnumFromPrisma(PowerPortType);
export type DcimPowerPortType = z.infer<typeof DcimPowerPortTypeSchema>;

export const DcimPowerOutletTypeSchema = zodEnumFromPrisma(PowerOutletType);
export type DcimPowerOutletType = z.infer<typeof DcimPowerOutletTypeSchema>;

export const DcimFeedLegPhaseSchema = zodEnumFromPrisma(FeedLegPhase);
export type DcimFeedLegPhase = z.infer<typeof DcimFeedLegPhaseSchema>;

export const DcimFeedSideSchema = z.enum(['A', 'B']);
export type DcimFeedSide = z.infer<typeof DcimFeedSideSchema>;

export const dcimFeedSideField = DcimFeedSideSchema.nullable().describe(
  "Redundancy feed (A red, B blue) named in this port's description, else inherited through its cable or feeding inlet",
);

export const DcimPowerOutletInletSchema = z.object({
  id: z.string().uuid().describe('Inlet power port UUID'),
  name: z.string().describe('Inlet power port name'),
  feedSide: dcimFeedSideField,
});

export const DcimPortTypeSchema = zodEnumFromPrisma(PortType);
export type DcimPortType = z.infer<typeof DcimPortTypeSchema>;

// Sibling of `InterfaceIpAddressSchema` in ./interface, which carries `prefix` (zone containment)
// instead of `status` (IPAM lifecycle) — the two endpoints expose different facets; don't merge.
export const DcimInterfaceIpSchema = z.object({
  id: z.string().uuid().describe('IpAddress UUID (used to unassign the address).'),
  address: z.string().describe('IP address, optionally in CIDR notation (e.g. "10.0.0.5/24").'),
  status: IpStatusSchema.describe('Lifecycle status of the assigned address.'),
  dnsName: z.string().nullable().describe('DNS name recorded on the address'),
  vrf: VrfSummarySchema.nullable().describe('VRF the address belongs to; null for the global table'),
});
export type DcimInterfaceIp = z.infer<typeof DcimInterfaceIpSchema>;

export const DcimInterfaceSchema = z.object({
  id: z.string().uuid().describe('Interface UUID'),
  name: z.string().describe('Interface name (e.g. eth0, bond0)'),
  type: DcimInterfaceTypeSchema.nullable().describe('Interface type (Ethernet speed, InfiniBand, etc.)'),
  enabled: z.boolean().describe('Whether the interface is enabled'),
  mtu: z.number().int().nullable().describe('Maximum transmission unit'),
  macAddress: z.string().nullable().describe('MAC address'),
  speed: z.number().int().nullable().describe('Link speed in Mbps'),
  mgmtOnly: z.boolean().describe('Whether this is a management-only interface'),
  markConnected: z
    .boolean()
    .describe('Whether the interface is treated as connected even without a live-detected link.'),
  mode: DcimInterfaceModeSchema.nullable().describe('VLAN mode (ACCESS or TAGGED)'),
  description: z.string().nullable().describe('Interface description'),
  linkType: DcimInterfaceLinkTypeSchema.nullable().describe('Link type (Ethernet or InfiniBand)'),
  guid: z.string().nullable().describe('InfiniBand GUID'),
  portState: z.string().nullable().describe('InfiniBand port state'),
  maxSpeedGbps: z.number().int().nullable().describe('Maximum speed in Gbps'),
  pciDeviceId: z.string().nullable().describe('PCI device ID'),
  lldpNeighborName: z.string().nullable().describe('LLDP neighbor system name'),
  lldpNeighborPort: z.string().nullable().describe('LLDP neighbor port identifier'),
  lldpNeighborDescr: z.string().nullable().describe('LLDP neighbor description'),
  lldpNeighborMgmtIp: z.string().nullable().describe('LLDP neighbor management IP'),
  driver: z.string().nullable().describe('Kernel driver reported by discovery'),
  operstate: z.string().nullable().describe('Operational state reported by discovery (up, down, dormant)'),
  linkOperUp: z.boolean().nullable().describe('Whether the link is operationally up; null when never observed'),
  linkPhysicalUp: z.boolean().nullable().describe('Whether the physical link is up; null when never observed'),
  deviceId: z.string().uuid().describe('Parent Hydra OS device UUID'),
  device: DeviceRoleSummarySchema.describe('Parent device'),
  lagId: z.string().uuid().nullable().describe('LAG/bond parent interface UUID'),
  lag: InterfaceSummarySchema.nullable().describe('LAG/bond this interface is a member of'),
  parentId: z.string().uuid().nullable().describe('Parent interface UUID (sub-interface)'),
  parent: InterfaceSummarySchema.nullable().describe('Parent interface of a sub-interface'),
  ipAddresses: z.array(DcimInterfaceIpSchema).describe('Live IP addresses assigned to this interface'),
  tags: z.array(TagSummarySchema).describe('Tags assigned to this interface, ordered by name'),
  ...connectionFields,
  createdAt: z.coerce.date().describe('Creation timestamp'),
  updatedAt: z.coerce.date().describe('Last update timestamp'),
});
export type DcimInterface = z.infer<typeof DcimInterfaceSchema>;

// Single source of truth — the server guard (interface.record.ts) and the web form validate MACs with
// this. Matches WELL-FORMED MACs only (rejects ''); the "empty = no MAC" passthrough is macAddressSchema's.
export const MAC_ADDRESS_REGEX = /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$|^(?:[0-9a-f]{2}-){5}[0-9a-f]{2}$/i;
// 1–15 chars (Linux IFNAMSIZ-1). Single source of truth — the server guard (interface.record.ts)
// imports this, so the contract rejects exactly the names the server would.
export const INTERFACE_NAME_REGEX = /^[A-Za-z0-9][A-Za-z0-9._@:-]{0,14}$/;
// Exported alongside the regex so the web form surfaces the same rejection text the contract uses —
// a single source of truth for the name-format message across client and contract.
export const INTERFACE_MTU_MIN = 68;
export const INTERFACE_MTU_MAX = 65536;
// Interface speed is stored in Mbps: discovery, the seeds and the forms all write that unit.
export const INTERFACE_SPEED_MAX = INT4_MAX;
export const INTERFACE_MTU_MESSAGE = `MTU must be between ${INTERFACE_MTU_MIN} and ${INTERFACE_MTU_MAX}`;
export const INTERFACE_NAME_MESSAGE =
  'Name must be 1–15 chars: start with a letter/digit, then letters, digits, or ._@:-';
export const macAddressSchema = z
  .string()
  .trim()
  .refine((v) => v === '' || MAC_ADDRESS_REGEX.test(v), 'MAC must be six hex octets separated by ":" or "-"');

export const CreateDcimInterfaceRequestSchema = z.object({
  name: z.string().regex(INTERFACE_NAME_REGEX, INTERFACE_NAME_MESSAGE).describe('Interface name'),
  type: DcimInterfaceTypeSchema.optional().describe('Interface type'),
  enabled: z.boolean().optional().describe('Whether the interface is enabled'),
  mtu: z.number().int().optional().describe('Maximum transmission unit'),
  macAddress: macAddressSchema.optional().describe('MAC address'),
  speed: z.number().int().positive().max(INTERFACE_SPEED_MAX).optional().describe('Positive link speed in Mbps'),
  mgmtOnly: z.boolean().optional().describe('Whether this is management-only'),
  markConnected: z.boolean().optional().describe('Whether the interface is treated as connected without a live link'),
  mode: DcimInterfaceModeSchema.optional().describe('VLAN mode'),
  description: z.string().trim().optional().describe('Interface description'),
  linkType: DcimInterfaceLinkTypeSchema.optional().describe('Link type'),
  guid: z.string().optional().describe('InfiniBand GUID'),
  portState: z.string().optional().describe('InfiniBand port state'),
  maxSpeedGbps: z.number().int().optional().describe('Maximum speed in Gbps'),
  pciDeviceId: z.string().optional().describe('PCI device ID'),
  lldpNeighborName: z.string().optional().describe('LLDP neighbor system name'),
  lldpNeighborPort: z.string().optional().describe('LLDP neighbor port identifier'),
  lldpNeighborDescr: z.string().optional().describe('LLDP neighbor description'),
  lldpNeighborMgmtIp: z.string().optional().describe('LLDP neighbor management IP'),
  deviceId: z.string().uuid().describe('Parent Hydra OS device UUID'),
  lagId: z.string().uuid().nullable().optional().describe('LAG/bond parent interface UUID'),
  parentId: z.string().uuid().nullable().optional().describe('Parent interface UUID'),
});
export type CreateDcimInterfaceRequest = z.infer<typeof CreateDcimInterfaceRequestSchema>;

export const UpdateDcimInterfaceRequestSchema = z.object({
  name: z.string().regex(INTERFACE_NAME_REGEX, INTERFACE_NAME_MESSAGE).optional().describe('Interface name'),
  type: DcimInterfaceTypeSchema.nullable().optional().describe('Interface type'),
  enabled: z.boolean().optional().describe('Whether the interface is enabled'),
  mtu: z.number().int().nullable().optional().describe('Maximum transmission unit'),
  macAddress: macAddressSchema.nullable().optional().describe('MAC address'),
  speed: z
    .number()
    .int()
    .positive()
    .max(INTERFACE_SPEED_MAX)
    .nullable()
    .optional()
    .describe('Positive link speed in Mbps'),
  mgmtOnly: z.boolean().optional().describe('Whether this is management-only'),
  markConnected: z.boolean().optional().describe('Whether the interface is treated as connected without a live link'),
  mode: DcimInterfaceModeSchema.nullable().optional().describe('VLAN mode'),
  description: z.string().trim().nullable().optional().describe('Interface description'),
  linkType: DcimInterfaceLinkTypeSchema.nullable().optional().describe('Link type'),
  guid: z.string().nullable().optional().describe('InfiniBand GUID'),
  portState: z.string().nullable().optional().describe('InfiniBand port state'),
  maxSpeedGbps: z.number().int().nullable().optional().describe('Maximum speed in Gbps'),
  pciDeviceId: z.string().nullable().optional().describe('PCI device ID'),
  lldpNeighborName: z.string().nullable().optional().describe('LLDP neighbor system name'),
  lldpNeighborPort: z.string().nullable().optional().describe('LLDP neighbor port identifier'),
  lldpNeighborDescr: z.string().nullable().optional().describe('LLDP neighbor description'),
  lldpNeighborMgmtIp: z.string().nullable().optional().describe('LLDP neighbor management IP'),
  lagId: z.string().uuid().nullable().optional().describe('LAG/bond parent interface UUID'),
  parentId: z.string().uuid().nullable().optional().describe('Parent interface UUID'),
});
export type UpdateDcimInterfaceRequest = z.infer<typeof UpdateDcimInterfaceRequestSchema>;

export const DcimInterfaceKindSchema = z.enum(['physical', 'virtual']).describe('virtual: VIRTUAL and BOND types');
export type DcimInterfaceKind = z.infer<typeof DcimInterfaceKindSchema>;

export const DcimInterfaceListQuerySchema = PaginationQuerySchema.extend({
  ...portListFilterFields,
  deviceModelId: z.string().uuid().optional().describe('Filter by the model of the parent device'),
  fabric: z.string().optional().describe('Filter by the fabric of the parent switch (east-west, north-south)'),
  switchRole: z.string().optional().describe('Filter by the role of the parent switch (leaf, spine, management)'),
  kind: DcimInterfaceKindSchema.optional().describe('Filter physical or virtual interfaces'),
  type: DcimInterfaceTypeSchema.optional().describe('Filter by interface type'),
  linkType: DcimInterfaceLinkTypeSchema.optional().describe('Filter by link type (ETHERNET / INFINIBAND)'),
  enabled: BooleanQueryParamSchema.optional().describe('Filter by enabled state'),
  mgmtOnly: BooleanQueryParamSchema.optional().describe('Filter by management-only interfaces'),
  hasIp: BooleanQueryParamSchema.optional().describe('Filter by whether a live IP address is assigned'),
});
export type DcimInterfaceListQuery = z.infer<typeof DcimInterfaceListQuerySchema>;

export const DcimInterfaceListResponseSchema = createPaginatedResponseSchema(DcimInterfaceSchema);
export type DcimInterfaceListResponse = z.infer<typeof DcimInterfaceListResponseSchema>;

const InterfaceMemberSchema = InterfaceSummarySchema.extend({
  type: DcimInterfaceTypeSchema.nullable().describe('Interface type'),
  enabled: z.boolean().describe('Whether the interface is enabled'),
});

export const DcimInterfaceDetailSchema = DcimInterfaceSchema.extend({
  children: z.array(InterfaceMemberSchema).describe('Live sub-interfaces whose parent is this interface'),
  lagMembers: z.array(InterfaceMemberSchema).describe('Live interfaces bonded into this LAG'),
});
export type DcimInterfaceDetail = z.infer<typeof DcimInterfaceDetailSchema>;

export const DeviceInterfacesResponseSchema = z.array(DcimInterfaceSchema);
export type DeviceInterfacesResponse = z.infer<typeof DeviceInterfacesResponseSchema>;

// A create within a bulk apply: same as CreateDcimInterfaceRequest but the parent
// device is taken from the path, so `deviceId` is omitted here.
export const BulkCreateDcimInterfaceSchema = CreateDcimInterfaceRequestSchema.omit({ deviceId: true });
export type BulkCreateDcimInterface = z.infer<typeof BulkCreateDcimInterfaceSchema>;

// An update within a bulk apply: the interface UUID plus the same optional fields
// as a single-row update.
export const BulkUpdateDcimInterfaceSchema = UpdateDcimInterfaceRequestSchema.extend({
  id: z.string().uuid().describe('UUID of the interface to update'),
});
export type BulkUpdateDcimInterface = z.infer<typeof BulkUpdateDcimInterfaceSchema>;

// Caps the whole batch (creates + updates + deletes), not each array independently — that would let
// one request carry 3× this many DB writes in a single long-lived transaction (lock-contention DoS).
export const MAX_BULK_INTERFACE_OPS = 128;

export const BulkUpdateDeviceInterfacesRequestSchema = z
  .object({
    // No per-array `.max` — the combined `.refine` below caps the total, which subsumes any single
    // array's length (an over-cap single array also over-caps the total).
    creates: z.array(BulkCreateDcimInterfaceSchema).default([]).describe('New interfaces to create on the device.'),
    updates: z
      .array(BulkUpdateDcimInterfaceSchema)
      .default([])
      .describe('Existing interfaces to update, keyed by UUID.'),
    deletes: z.array(z.string().uuid()).default([]).describe('UUIDs of interfaces to delete from the device.'),
  })
  .refine((v) => v.creates.length + v.updates.length + v.deletes.length <= MAX_BULK_INTERFACE_OPS, {
    message: `Total bulk interface operations must not exceed ${MAX_BULK_INTERFACE_OPS}`,
  })
  // The same interface can't be both updated and deleted in one apply — the server rejects it (a
  // P2025 mid-transaction crash otherwise), so pin the invariant in the contract too.
  .refine(
    (v) => {
      const deleteSet = new Set(v.deletes);
      return v.updates.every((u) => !deleteSet.has(u.id));
    },
    { message: 'An interface UUID cannot appear in both updates and deletes' },
  )
  // The server dedups `updates` into a Map keyed by id, so a duplicate would slip its rename past the
  // name-uniqueness pre-flight and collide mid-transaction (500 instead of a clean 400).
  .refine((v) => new Set(v.updates.map((u) => u.id)).size === v.updates.length, {
    message: 'An interface UUID cannot appear more than once in updates',
  });
export type BulkUpdateDeviceInterfacesRequest = z.infer<typeof BulkUpdateDeviceInterfacesRequestSchema>;

export const RackZoneSummarySchema = ZoneSummarySchema.extend({
  region: RegionSummarySchema.nullable().describe('Region the zone belongs to, or null when unassigned'),
});

export const DcimRackSchema = z.object({
  id: z.string().uuid().describe('Rack UUID'),
  name: z.string().describe('Rack name'),
  facilityId: z.string().nullable().describe('Facility ID the DC floor uses for the rack, unique per zone'),
  status: DcimRackStatusSchema.describe('Rack status'),
  roleId: z.string().uuid().nullable().describe('Rack role UUID'),
  role: RackRoleSummarySchema.nullable().describe('Rack role from the rack role catalog'),
  heightU: z.number().int().describe('Rack height in rack units'),
  startingUnit: z.number().int().describe('First rack unit number'),
  description: z.string().nullable().describe('Rack description'),
  serial: z.string().nullable().describe('Rack serial number'),
  assetTag: z.string().nullable().describe('Asset tag'),
  zoneId: z.string().uuid().describe('Zone UUID'),
  zone: RackZoneSummarySchema.describe('Zone the rack stands in, with its region'),
  organizationId: z.string().uuid().nullable().describe('Owning organization UUID'),
  organization: OrganizationSummarySchema.nullable().describe('Owning organization, or null when unowned'),
  deviceCount: z.number().int().describe('Devices racked here, including 0U devices without a position'),
  usedU: z.number().describe('Rack units taken by positioned devices (sum of their heights)'),
  utilizationPct: z.number().int().describe('usedU as a percentage of the rack height, 0-100'),
  tags: z.array(TagSummarySchema).describe('Tags assigned to this rack, ordered by name'),
  createdAt: z.coerce.date().describe('Creation timestamp'),
  updatedAt: z.coerce.date().describe('Last update timestamp'),
});
export type DcimRack = z.infer<typeof DcimRackSchema>;

export const UnrackedDeviceCountSchema = z.object({
  role: DeviceRoleSchema.nullable().describe('Device role, or null for devices without one'),
  count: z.number().int().describe('Devices of this role in the zone that sit in no rack'),
});
export type UnrackedDeviceCount = z.infer<typeof UnrackedDeviceCountSchema>;

export const DcimRackDetailSchema = DcimRackSchema.extend({
  siblings: z
    .object({
      prev: RackSummarySchema.nullable().describe('Previous rack in the same zone by name, or null at the start'),
      next: RackSummarySchema.nullable().describe('Next rack in the same zone by name, or null at the end'),
    })
    .describe('Neighbouring racks in the same zone, in natural name order'),
  unrackedInZone: z
    .array(UnrackedDeviceCountSchema)
    .describe("Devices in this rack's zone that are not racked anywhere, counted per role"),
});
export type DcimRackDetail = z.infer<typeof DcimRackDetailSchema>;

export const DcimRackNameSchema = z
  .string()
  .trim()
  .min(1, 'Rack name is required')
  .max(100, 'Rack name must be at most 100 characters')
  .describe('Rack name, 1–100 characters once surrounding whitespace is trimmed');

export const CreateDcimRackRequestSchema = z.object({
  name: DcimRackNameSchema,
  facilityId: z
    .string()
    .trim()
    .min(1)
    .max(50)
    .optional()
    .describe('Facility ID the DC floor uses for the rack, unique per zone'),
  status: DcimRackStatusSchema.optional().describe('Rack status'),
  roleId: z.string().uuid().optional().describe('Rack role UUID'),
  heightU: z.number().int().min(1).max(1000).optional().describe('Rack height in rack units'),
  startingUnit: z.number().int().min(1).max(1000).optional().describe('First rack unit number'),
  description: z.string().trim().optional().describe('Rack description'),
  serial: z.string().trim().optional().describe('Rack serial number'),
  assetTag: z.string().trim().optional().describe('Asset tag'),
  zoneId: z.string().uuid().describe('Zone UUID'),
});
export type CreateDcimRackRequest = z.infer<typeof CreateDcimRackRequestSchema>;

export const UpdateDcimRackRequestSchema = z.object({
  name: DcimRackNameSchema.optional(),
  facilityId: z
    .string()
    .trim()
    .min(1)
    .max(50)
    .nullable()
    .optional()
    .describe('Facility ID the DC floor uses for the rack, unique per zone, or null to clear it'),
  status: DcimRackStatusSchema.optional().describe('Rack status'),
  roleId: z.string().uuid().nullable().optional().describe('Rack role UUID, or null to clear it'),
  heightU: z.number().int().min(1).max(1000).optional().describe('Rack height in rack units'),
  startingUnit: z.number().int().min(1).max(1000).optional().describe('First rack unit number'),
  description: z.string().trim().nullable().optional().describe('Rack description'),
  serial: z.string().trim().nullable().optional().describe('Rack serial number'),
  assetTag: z.string().trim().nullable().optional().describe('Asset tag'),
});
export type UpdateDcimRackRequest = z.infer<typeof UpdateDcimRackRequestSchema>;

export const DcimRackListQuerySchema = PaginationQuerySchema.extend({
  zoneId: z.string().uuid().optional().describe('Filter by zone UUID'),
  status: DcimRackStatusSchema.optional().describe('Filter by rack status'),
  roleId: z.string().uuid().optional().describe('Filter by rack role UUID'),
  tagId: TagIdFilterSchema,
});
export type DcimRackListQuery = z.infer<typeof DcimRackListQuerySchema>;

export const DcimRackListResponseSchema = createPaginatedResponseSchema(DcimRackSchema);
export type DcimRackListResponse = z.infer<typeof DcimRackListResponseSchema>;

export const DcimRackFaceSchema = zodEnumFromPrisma(RackFace);

export const DcimRackPositionSchema = z
  .number()
  .positive()
  .multipleOf(0.5)
  .describe(
    'Lowest rack unit the device occupies (half units allowed); null for a 0U device racked without a position',
  );

export const DcimRackAssignmentSchema = z.object({
  id: z.string().uuid().describe('Rack assignment UUID'),
  device: DeviceRoleSummarySchema.describe('Racked device'),
  deviceModel: DeviceModelSummarySchema.nullable().describe('Model of the racked device, or null when unknown'),
  rack: RackSummarySchema.describe('Rack the device sits in'),
  position: z.number().nullable().describe('Lowest rack unit the device occupies, or null for a 0U device'),
  face: DcimRackFaceSchema.describe('Rack face the device is mounted on'),
  heightU: z.number().int().describe('Rack units the device spans'),
});
export type DcimRackAssignment = z.infer<typeof DcimRackAssignmentSchema>;

export const DcimRackAssignmentListQuerySchema = PaginationQuerySchema.extend({
  rackId: z.string().uuid().describe('Rack whose assignments to list'),
});
export type DcimRackAssignmentListQuery = z.infer<typeof DcimRackAssignmentListQuerySchema>;

export const DcimRackAssignmentListResponseSchema = createPaginatedResponseSchema(DcimRackAssignmentSchema);
export type DcimRackAssignmentListResponse = z.infer<typeof DcimRackAssignmentListResponseSchema>;

export const CreateDcimRackAssignmentRequestSchema = z.object({
  rackId: z.string().uuid().describe('Rack to place the device in'),
  deviceId: z.string().uuid().describe("Device to rack; must be in the rack's zone and not racked yet"),
  position: DcimRackPositionSchema.nullable().optional(),
  face: DcimRackFaceSchema.optional().describe('Rack face, defaults to FRONT'),
  heightU: z
    .number()
    .int()
    .min(0)
    .max(1000)
    .optional()
    .describe('Rack units the device spans; defaults to the device model height, or 0 for a 0U device'),
});
export type CreateDcimRackAssignmentRequest = z.infer<typeof CreateDcimRackAssignmentRequestSchema>;

export const RackableDeviceListQuerySchema = z.object({
  search: z.string().optional().describe('Match on device name'),
});
export type RackableDeviceListQuery = z.infer<typeof RackableDeviceListQuerySchema>;

export const RackableDeviceListResponseSchema = z.object({
  data: z.array(DeviceRoleSummarySchema).describe("Up to 50 unracked devices of the rack's zone, by name"),
});
export type RackableDeviceListResponse = z.infer<typeof RackableDeviceListResponseSchema>;

export const UpdateDcimRackAssignmentRequestSchema = z.object({
  position: DcimRackPositionSchema.nullable().optional(),
  face: DcimRackFaceSchema.optional().describe('Rack face'),
  heightU: z.number().int().min(0).max(1000).optional().describe('Rack units the device spans'),
});
export type UpdateDcimRackAssignmentRequest = z.infer<typeof UpdateDcimRackAssignmentRequestSchema>;

export const DcimCableEndSchema = z
  .object({
    port: z
      .object({
        id: z.string().uuid().describe('Port UUID'),
        name: z.string().describe('Port name'),
        type: DcimCableTerminationTypeSchema.describe('Port kind'),
      })
      .strict()
      .describe('Port this cable end lands on'),
    device: DeviceRoleSummarySchema.nullable().describe('Device that hosts the port; null for a circuit side'),
    circuit: CableEndCircuitSchema.nullable().describe('Circuit side the cable lands on; null for a device port'),
    rack: RackNameSummarySchema.nullable().describe('Rack the device is mounted in, or null when unracked'),
    zone: ZoneSummarySchema.nullable().describe('Zone of the device, or null when unassigned'),
  })
  .strict();
export type DcimCableEnd = z.infer<typeof DcimCableEndSchema>;

export const DcimCableSchema = z.object({
  id: z.string().uuid().describe('Cable UUID'),
  type: DcimCableTypeSchema.nullable().describe('Cable type'),
  status: DcimCableStatusSchema.describe('Cable status'),
  label: z.string().nullable().describe('Cable label'),
  color: z.string().nullable().describe('Cable color (hex code)'),
  length: z.number().nullable().describe('Cable length'),
  lengthUnit: DcimCableLengthUnitSchema.nullable().describe('Unit for cable length'),
  description: z.string().nullable().describe('Cable description'),
  cableDetails: z.string().nullable().describe('Free-form cable details such as part number or vendor notes'),
  aTermination: DcimCableEndSchema.nullable().describe('A-side end, or null when the A side has no termination'),
  bTermination: DcimCableEndSchema.nullable().describe('B-side end, or null when the B side has no termination'),
  terminationCount: z.number().int().min(0).max(2).describe('Number of terminations on the cable (0 to 2)'),
  typeMismatch: z
    .boolean()
    .describe('True when both ends are interfaces of different types (media or speed class differ)'),
  tags: z.array(TagSummarySchema).describe('Tags assigned to this cable'),
  createdAt: z.coerce.date().describe('Creation timestamp'),
  updatedAt: z.coerce.date().describe('Last update timestamp'),
});
export type DcimCable = z.infer<typeof DcimCableSchema>;

const DcimCablePortSlugSchema = z
  .nativeEnum(CABLE_PORT_SLUGS satisfies Record<CableTerminationType, string>)
  .describe('Port kind as a URL slug, e.g. interface, front-port, rear-port');

export const DcimCableTracePathParamsSchema = z.object({
  portType: DcimCablePortSlugSchema,
  portId: z.string().uuid().describe('UUID of the port the trace starts from'),
});

const DcimCableTraceEndSchema = DcimCableEndSchema.pick({ port: true, device: true, circuit: true });
export type DcimCableTraceEnd = z.infer<typeof DcimCableTraceEndSchema>;

const DcimCableTraceSegmentSchema = z
  .object({
    near: DcimCableTraceEndSchema.describe('Port the segment leaves from'),
    cable: DcimCableSchema.pick({ id: true, label: true, status: true, type: true, length: true, lengthUnit: true })
      .strict()
      .describe('Cable that carries this segment'),
    far: DcimCableTraceEndSchema.nullable().describe(
      'Port on the other side of the cable, or null when that side has no termination or is not visible',
    ),
  })
  .strict();
export type DcimCableTraceSegment = z.infer<typeof DcimCableTraceSegmentSchema>;

const DcimCablePatchPanelHopSchema = z
  .object({
    frontPort: FrontPortSummarySchema.describe('Patch-panel front port the path crosses'),
    rearPort: RearPortSummarySchema.describe('Rear port of the same patch panel'),
    position: z.number().int().min(1).describe('Rear port position that maps to the front port'),
  })
  .strict();

const DcimCableCircuitHopSchema = z
  .object({
    circuit: CircuitSummarySchema.describe('Circuit the path crosses'),
    fromSide: zodEnumFromPrisma(CircuitTerminationSide).describe('Circuit side the path enters on'),
    toSide: zodEnumFromPrisma(CircuitTerminationSide).describe('Circuit side the path leaves from'),
  })
  .strict();

const DcimCableTraceHopSchema = z.union([DcimCablePatchPanelHopSchema, DcimCableCircuitHopSchema]);
export type DcimCableTraceHop = z.infer<typeof DcimCableTraceHopSchema>;

const DcimCableTraceRelatedPathSchema = z
  .object({
    origin: DcimCableTraceEndSchema.nullable().describe('Endpoint the path starts from, or null when incomplete'),
    destination: DcimCableTraceEndSchema.nullable().describe('Endpoint the path ends at, or null when incomplete'),
    segmentCount: z.number().int().min(1).describe('Number of cables on the path'),
  })
  .strict();
export type DcimCableTraceRelatedPath = z.infer<typeof DcimCableTraceRelatedPathSchema>;

const DcimCableTraceStopReasonSchema = z
  .enum([
    'endpoint',
    'providerNetwork',
    'notCabled',
    'farEndMissing',
    'split',
    'noFrontPort',
    'noCircuitPeer',
    'loop',
    'maxSegments',
    'ambiguous',
  ])
  .describe(
    'Why the trace stopped. endpoint: reached an interface, console or power port. providerNetwork: the circuit peer ends on a provider network. notCabled: a port on the path has no cable. farEndMissing: a cable has no far termination, or its far port is gone or not visible. split: a multi-position rear port was reached with no position to follow. noFrontPort: no front port maps to the rear port position. noCircuitPeer: the circuit has no termination on its other side. loop: the path came back to a cable it already crossed. maxSegments: the path reached 32 cables. ambiguous: a port on the path carries more than one live cable.',
  );
export type DcimCableTraceStopReason = z.infer<typeof DcimCableTraceStopReasonSchema>;

export const DcimCableTraceSchema = z
  .object({
    origin: DcimCableTraceEndSchema.describe('Port the trace starts from'),
    complete: z
      .boolean()
      .describe('True when stopReason is endpoint or providerNetwork, so the last segment reaches the destination'),
    stopReason: DcimCableTraceStopReasonSchema,
    segments: z.array(DcimCableTraceSegmentSchema).describe('Cables on the path in order, starting at the origin'),
    hops: z
      .array(DcimCableTraceHopSchema)
      .describe('Patch-panel and circuit pass-throughs; hops[i] sits between segments[i] and segments[i + 1]'),
    totalLengthM: z
      .number()
      .nullable()
      .describe('Sum of the known cable lengths in meters, or null when none is known'),
    lengthDefinitive: z.boolean().describe('False when a cable on the path has no length, so the total is a minimum'),
    relatedPaths: z
      .array(DcimCableTraceRelatedPathSchema)
      .describe('Every path through this port when it is a patch-panel port; empty for an endpoint'),
  })
  .strict();
export type DcimCableTrace = z.infer<typeof DcimCableTraceSchema>;

export const CABLE_LABEL_BLANK_MESSAGE = 'Label cannot be blank';

// The leading "#" is optional: the customer color picker and imported rows both store bare hex.
export const CABLE_COLOR_PATTERN = /^#?[0-9a-fA-F]{6}$/;
export const CABLE_COLOR_MESSAGE = 'Color must be a 6-digit hex value';

// Generous in every unit the model offers (meters, centimeters, feet, inches), so no per-unit cap.
export const CABLE_LENGTH_MAX = 100_000;
export const CABLE_LENGTH_RANGE_MESSAGE = `Length must be a positive number no greater than ${CABLE_LENGTH_MAX}`;

export const DcimCableLabelSchema = z.string().trim().min(1, CABLE_LABEL_BLANK_MESSAGE);
export const DcimCableColorSchema = z.string().trim().regex(CABLE_COLOR_PATTERN, CABLE_COLOR_MESSAGE);
export const DcimCableLengthSchema = z
  .number()
  .positive(CABLE_LENGTH_RANGE_MESSAGE)
  .finite(CABLE_LENGTH_RANGE_MESSAGE)
  .max(CABLE_LENGTH_MAX, CABLE_LENGTH_RANGE_MESSAGE);

export const DcimCableLabelInputSchema = z
  .string()
  .refine((value) => value === '' || value.trim() !== '', CABLE_LABEL_BLANK_MESSAGE)
  .transform((value) => value.trim())
  .describe('Optional cable-label form input: empty, or a label that is more than whitespace');

export const DcimCableColorInputSchema = z
  .string()
  .trim()
  .refine((value) => value === '' || CABLE_COLOR_PATTERN.test(value), CABLE_COLOR_MESSAGE)
  .describe('Optional cable-color form input: empty, or six hex digits with an optional leading "#"');

export const DcimCableLengthInputSchema = z
  .string()
  .trim()
  .refine((value) => {
    if (value === '') return true;
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 && parsed <= CABLE_LENGTH_MAX;
  }, CABLE_LENGTH_RANGE_MESSAGE)
  .describe(`Optional cable-length form input: empty, or a positive number up to ${CABLE_LENGTH_MAX}`);

export const CreateDcimCableRequestSchema = z.object({
  type: DcimCableTypeSchema.optional().describe('Cable type'),
  status: DcimCableStatusSchema.optional().describe('Cable status'),
  label: DcimCableLabelSchema.optional().describe('Cable label'),
  color: DcimCableColorSchema.optional().describe('Cable color (hex code)'),
  length: DcimCableLengthSchema.optional().describe('Cable length'),
  lengthUnit: DcimCableLengthUnitSchema.optional().describe('Unit for cable length'),
  description: z.string().trim().optional().describe('Cable description'),
  cableDetails: z.string().trim().optional().describe('Free-form cable details such as part number or vendor notes'),
  aTermination: DcimCableTerminationInputSchema.describe('The A-side port this cable connects to'),
  bTermination: DcimCableTerminationInputSchema.describe('The B-side port this cable connects to'),
});
export type CreateDcimCableRequest = z.infer<typeof CreateDcimCableRequestSchema>;

export const UpdateDcimCableRequestSchema = z.object({
  type: DcimCableTypeSchema.nullable().optional().describe('Cable type'),
  status: DcimCableStatusSchema.optional().describe('Cable status'),
  label: DcimCableLabelSchema.nullable().optional().describe('Cable label'),
  color: DcimCableColorSchema.nullable().optional().describe('Cable color (hex code)'),
  length: DcimCableLengthSchema.nullable().optional().describe('Cable length'),
  lengthUnit: DcimCableLengthUnitSchema.nullable().optional().describe('Unit for cable length'),
  description: z.string().trim().nullable().optional().describe('Cable description'),
  cableDetails: z
    .string()
    .trim()
    .nullable()
    .optional()
    .describe('Free-form cable details such as part number or vendor notes'),
});
export type UpdateDcimCableRequest = z.infer<typeof UpdateDcimCableRequestSchema>;

export const DcimCableSideSchema = zodEnumFromPrisma(CableSide).describe('Cable side');
export type DcimCableSide = z.infer<typeof DcimCableSideSchema>;

export const DcimCableListQuerySchema = PaginationQuerySchema.extend({
  status: DcimCableStatusSchema.optional().describe('Filter by cable status'),
  type: DcimCableTypeSchema.optional().describe('Filter by cable type'),
  zoneId: z.string().uuid().optional().describe('Filter by the zone of a device on either end'),
  rackId: z.string().uuid().optional().describe('Filter by the rack of a device on either end'),
  deviceId: z.string().uuid().optional().describe('Filter by a device on either end'),
  unterminated: BooleanQueryParamSchema.optional().describe('Filter by whether the cable has fewer than two ends'),
  typeMismatch: BooleanQueryParamSchema.optional().describe(
    'Filter by whether both ends are interfaces of different types',
  ),
  tagId: TagIdFilterSchema,
});
export type DcimCableListQuery = z.infer<typeof DcimCableListQuerySchema>;

export const DcimCableListResponseSchema = createPaginatedResponseSchema(DcimCableSchema);
export type DcimCableListResponse = z.infer<typeof DcimCableListResponseSchema>;

export const DcimConsolePortSchema = z.object({
  id: z.string().uuid().describe('Console port UUID'),
  name: z.string().describe('Console port name'),
  type: DcimConsolePortTypeSchema.nullable().describe('Console port connector type'),
  speed: z.number().int().nullable().describe('Port speed in bps'),
  description: z.string().nullable().describe('Console port description'),
  deviceId: z.string().uuid().describe('Parent device UUID'),
  device: DeviceRoleSummarySchema.describe('Parent device'),
  ...connectionFields,
  tags: z.array(TagSummarySchema).describe('Tags assigned to this console port'),
  createdAt: z.coerce.date().describe('Creation timestamp'),
  updatedAt: z.coerce.date().describe('Last update timestamp'),
});
export type DcimConsolePort = z.infer<typeof DcimConsolePortSchema>;

export const DcimConsolePortNameSchema = z
  .string()
  .trim()
  .min(1, 'Console port name is required')
  .max(100, 'Console port name must be at most 100 characters')
  .describe('Console port name, 1–100 characters once surrounding whitespace is trimmed');

export const CreateDcimConsolePortRequestSchema = z.object({
  name: DcimConsolePortNameSchema,
  type: DcimConsolePortTypeSchema.optional().describe('Console port connector type'),
  speed: z.number().int().optional().describe('Port speed in bps'),
  description: z.string().trim().optional().describe('Console port description'),
  deviceId: z.string().uuid().describe('Parent device UUID'),
});
export type CreateDcimConsolePortRequest = z.infer<typeof CreateDcimConsolePortRequestSchema>;

export const UpdateDcimConsolePortRequestSchema = z.object({
  name: DcimConsolePortNameSchema.optional(),
  type: DcimConsolePortTypeSchema.nullable().optional().describe('Console port connector type'),
  speed: z.number().int().nullable().optional().describe('Port speed in bps'),
  description: z.string().trim().nullable().optional().describe('Console port description'),
});
export type UpdateDcimConsolePortRequest = z.infer<typeof UpdateDcimConsolePortRequestSchema>;

export const DcimConsolePortListQuerySchema = PaginationQuerySchema.extend({
  ...portListFilterFields,
  type: DcimConsolePortTypeSchema.optional().describe('Filter by connector type'),
});
export type DcimConsolePortListQuery = z.infer<typeof DcimConsolePortListQuerySchema>;

export const DcimConsolePortListResponseSchema = createPaginatedResponseSchema(DcimConsolePortSchema);
export type DcimConsolePortListResponse = z.infer<typeof DcimConsolePortListResponseSchema>;

export const DcimConsoleServerPortSchema = z.object({
  id: z.string().uuid().describe('Console server port UUID'),
  name: z.string().describe('Console server port name'),
  type: DcimConsolePortTypeSchema.nullable().describe('Console server port connector type'),
  speed: z.number().int().nullable().describe('Port speed in bps'),
  description: z.string().nullable().describe('Console server port description'),
  deviceId: z.string().uuid().describe('Parent device UUID'),
  device: DeviceRoleSummarySchema.describe('Parent device'),
  ...connectionFields,
  tags: z.array(TagSummarySchema).describe('Tags assigned to this console server port'),
  createdAt: z.coerce.date().describe('Creation timestamp'),
  updatedAt: z.coerce.date().describe('Last update timestamp'),
});
export type DcimConsoleServerPort = z.infer<typeof DcimConsoleServerPortSchema>;

export const DcimConsoleServerPortNameSchema = z
  .string()
  .trim()
  .min(1, 'Console server port name is required')
  .max(100, 'Console server port name must be at most 100 characters')
  .describe('Console server port name, 1–100 characters once surrounding whitespace is trimmed');

export const CreateDcimConsoleServerPortRequestSchema = z.object({
  name: DcimConsoleServerPortNameSchema,
  type: DcimConsolePortTypeSchema.optional().describe('Console server port connector type'),
  speed: z.number().int().optional().describe('Port speed in bps'),
  description: z.string().trim().optional().describe('Console server port description'),
  deviceId: z.string().uuid().describe('Parent device UUID'),
});
export type CreateDcimConsoleServerPortRequest = z.infer<typeof CreateDcimConsoleServerPortRequestSchema>;

export const UpdateDcimConsoleServerPortRequestSchema = z.object({
  name: DcimConsoleServerPortNameSchema.optional(),
  type: DcimConsolePortTypeSchema.nullable().optional().describe('Console server port connector type'),
  speed: z.number().int().nullable().optional().describe('Port speed in bps'),
  description: z.string().trim().nullable().optional().describe('Console server port description'),
});
export type UpdateDcimConsoleServerPortRequest = z.infer<typeof UpdateDcimConsoleServerPortRequestSchema>;

export const DcimConsoleServerPortListQuerySchema = PaginationQuerySchema.extend({
  ...portListFilterFields,
  type: DcimConsolePortTypeSchema.optional().describe('Filter by connector type'),
});
export type DcimConsoleServerPortListQuery = z.infer<typeof DcimConsoleServerPortListQuerySchema>;

export const DcimConsoleServerPortListResponseSchema = createPaginatedResponseSchema(DcimConsoleServerPortSchema);
export type DcimConsoleServerPortListResponse = z.infer<typeof DcimConsoleServerPortListResponseSchema>;

export const DcimPowerPortSchema = z.object({
  id: z.string().uuid().describe('Power port UUID'),
  name: z.string().describe('Power port name'),
  type: DcimPowerPortTypeSchema.nullable().describe('Power port connector type'),
  maximumDraw: z.number().int().nullable().describe('Maximum power draw in watts'),
  allocatedDraw: z.number().int().nullable().describe('Allocated power draw in watts'),
  description: z.string().nullable().describe('Power port description'),
  deviceId: z.string().uuid().describe('Parent device UUID'),
  device: DeviceRoleSummarySchema.describe('Parent device'),
  feedSide: dcimFeedSideField,
  ...connectionFields,
  tags: z.array(TagSummarySchema).describe('Tags assigned to this power port'),
  createdAt: z.coerce.date().describe('Creation timestamp'),
  updatedAt: z.coerce.date().describe('Last update timestamp'),
});
export type DcimPowerPort = z.infer<typeof DcimPowerPortSchema>;

export const DcimPowerPortNameSchema = z
  .string()
  .trim()
  .min(1, 'Power port name is required')
  .max(100, 'Power port name must be at most 100 characters');

export const DcimPowerDrawSchema = z
  .number()
  .int()
  .nonnegative()
  .max(INT4_MAX, `Power draw must be at most ${INT4_MAX} watts`);

export const CreateDcimPowerPortRequestSchema = z.object({
  name: DcimPowerPortNameSchema.describe('Power port name, 1–100 characters once surrounding whitespace is trimmed'),
  type: DcimPowerPortTypeSchema.optional().describe('Power port connector type'),
  maximumDraw: DcimPowerDrawSchema.optional().describe('Maximum power draw in watts'),
  allocatedDraw: DcimPowerDrawSchema.optional().describe('Allocated power draw in watts'),
  description: z.string().trim().optional().describe('Power port description'),
  deviceId: z.string().uuid().describe('Parent device UUID'),
});
export type CreateDcimPowerPortRequest = z.infer<typeof CreateDcimPowerPortRequestSchema>;

export const UpdateDcimPowerPortRequestSchema = z.object({
  name: DcimPowerPortNameSchema.optional().describe(
    'Power port name, 1–100 characters once surrounding whitespace is trimmed',
  ),
  type: DcimPowerPortTypeSchema.nullable().optional().describe('Power port connector type'),
  maximumDraw: DcimPowerDrawSchema.nullable().optional().describe('Maximum power draw in watts'),
  allocatedDraw: DcimPowerDrawSchema.nullable().optional().describe('Allocated power draw in watts'),
  description: z.string().trim().nullable().optional().describe('Power port description'),
});
export type UpdateDcimPowerPortRequest = z.infer<typeof UpdateDcimPowerPortRequestSchema>;

export const DcimPowerPortListQuerySchema = PaginationQuerySchema.extend({
  ...portListFilterFields,
  type: DcimPowerPortTypeSchema.optional().describe('Filter by connector type'),
  feedSide: DcimFeedSideSchema.optional().describe('Filter by derived redundancy feed'),
});
export type DcimPowerPortListQuery = z.infer<typeof DcimPowerPortListQuerySchema>;

export const DcimPowerPortListResponseSchema = createPaginatedResponseSchema(DcimPowerPortSchema);
export type DcimPowerPortListResponse = z.infer<typeof DcimPowerPortListResponseSchema>;

export const DcimPowerOutletSchema = z.object({
  id: z.string().uuid().describe('Power outlet UUID'),
  name: z.string().describe('Power outlet name'),
  type: DcimPowerOutletTypeSchema.nullable().describe('Power outlet connector type'),
  feedLegPhase: DcimFeedLegPhaseSchema.nullable().describe('Feed leg phase (A, B, or C)'),
  description: z.string().nullable().describe('Power outlet description'),
  deviceId: z.string().uuid().describe('Parent device UUID'),
  device: DeviceRoleSummarySchema.describe('Parent device'),
  powerPort: DcimPowerOutletInletSchema.nullable().describe('Power port on the same device that feeds this outlet'),
  feedSide: dcimFeedSideField,
  ...connectionFields,
  tags: z.array(TagSummarySchema).describe('Tags assigned to this power outlet'),
  createdAt: z.coerce.date().describe('Creation timestamp'),
  updatedAt: z.coerce.date().describe('Last update timestamp'),
});
export type DcimPowerOutlet = z.infer<typeof DcimPowerOutletSchema>;

export const DcimPowerOutletNameSchema = z
  .string()
  .trim()
  .min(1, 'Power outlet name is required')
  .max(100, 'Power outlet name must be at most 100 characters');

export const CreateDcimPowerOutletRequestSchema = z.object({
  name: DcimPowerOutletNameSchema.describe(
    'Power outlet name, 1–100 characters once surrounding whitespace is trimmed',
  ),
  type: DcimPowerOutletTypeSchema.optional().describe('Power outlet connector type'),
  feedLegPhase: DcimFeedLegPhaseSchema.optional().describe('Feed leg phase'),
  description: z.string().trim().optional().describe('Power outlet description'),
  deviceId: z.string().uuid().describe('Parent device UUID'),
  powerPortId: z.string().uuid().optional().describe('Power port on the same device that feeds this outlet'),
});
export type CreateDcimPowerOutletRequest = z.infer<typeof CreateDcimPowerOutletRequestSchema>;

export const UpdateDcimPowerOutletRequestSchema = z.object({
  name: DcimPowerOutletNameSchema.optional().describe(
    'Power outlet name, 1–100 characters once surrounding whitespace is trimmed',
  ),
  type: DcimPowerOutletTypeSchema.nullable().optional().describe('Power outlet connector type'),
  feedLegPhase: DcimFeedLegPhaseSchema.nullable().optional().describe('Feed leg phase'),
  description: z.string().trim().nullable().optional().describe('Power outlet description'),
  powerPortId: z
    .string()
    .uuid()
    .nullable()
    .optional()
    .describe('Power port on the same device that feeds this outlet; null unlinks it'),
});
export type UpdateDcimPowerOutletRequest = z.infer<typeof UpdateDcimPowerOutletRequestSchema>;

export const DcimPowerOutletListQuerySchema = PaginationQuerySchema.extend({
  ...portListFilterFields,
  feedSide: DcimFeedSideSchema.optional().describe('Filter by derived redundancy feed'),
  type: DcimPowerOutletTypeSchema.optional().describe('Filter by connector type'),
  feedLegPhase: DcimFeedLegPhaseSchema.optional().describe('Filter by feed leg phase'),
  powerPortId: z.string().uuid().optional().describe('Filter by the power port that feeds the outlets'),
});
export type DcimPowerOutletListQuery = z.infer<typeof DcimPowerOutletListQuerySchema>;

export const DcimPowerOutletListResponseSchema = createPaginatedResponseSchema(DcimPowerOutletSchema);
export type DcimPowerOutletListResponse = z.infer<typeof DcimPowerOutletListResponseSchema>;

export const DcimFrontPortSchema = z.object({
  id: z.string().uuid().describe('Front port UUID'),
  name: z.string().describe('Front port name'),
  type: DcimPortTypeSchema.describe('Front port connector type'),
  rearPortPosition: z.number().int().describe('Position on the rear port'),
  description: z.string().nullable().describe('Front port description'),
  deviceId: z.string().uuid().describe('Parent device UUID'),
  device: DeviceRoleSummarySchema.describe('Parent device'),
  rearPortId: z.string().uuid().describe('Associated rear port UUID'),
  rearPort: z
    .object({
      id: z.string().uuid().describe('Rear port UUID'),
      name: z.string().describe('Rear port name'),
      positions: z.number().int().describe('Number of front port positions on the rear port'),
    })
    .describe('Rear port this front port passes through'),
  ...connectionFields,
  tags: z.array(TagSummarySchema).describe('Tags assigned to this front port'),
  createdAt: z.coerce.date().describe('Creation timestamp'),
  updatedAt: z.coerce.date().describe('Last update timestamp'),
});
export type DcimFrontPort = z.infer<typeof DcimFrontPortSchema>;

export const DcimFrontPortNameSchema = z
  .string()
  .trim()
  .min(1, 'Front port name is required')
  .max(100, 'Front port name must be at most 100 characters');

export const CreateDcimFrontPortRequestSchema = z.object({
  name: DcimFrontPortNameSchema.describe('Front port name, 1–100 characters once surrounding whitespace is trimmed'),
  type: DcimPortTypeSchema.describe('Front port connector type'),
  rearPortPosition: z.number().int().min(1).optional().describe('Position on the rear port'),
  description: z.string().trim().optional().describe('Front port description'),
  deviceId: z.string().uuid().describe('Parent device UUID'),
  rearPortId: z.string().uuid().describe('Associated rear port UUID'),
});
export type CreateDcimFrontPortRequest = z.infer<typeof CreateDcimFrontPortRequestSchema>;

export const UpdateDcimFrontPortRequestSchema = z.object({
  name: DcimFrontPortNameSchema.optional().describe(
    'Front port name, 1–100 characters once surrounding whitespace is trimmed',
  ),
  type: DcimPortTypeSchema.optional().describe('Front port connector type'),
  rearPortPosition: z.number().int().min(1).optional().describe('Position on the rear port'),
  description: z.string().trim().nullable().optional().describe('Front port description'),
  rearPortId: z.string().uuid().optional().describe('Associated rear port UUID'),
});
export type UpdateDcimFrontPortRequest = z.infer<typeof UpdateDcimFrontPortRequestSchema>;

export const DcimFrontPortListQuerySchema = PaginationQuerySchema.extend({
  ...portListFilterFields,
  rearPortId: z.string().uuid().optional().describe('Filter by rear port UUID'),
  type: DcimPortTypeSchema.optional().describe('Filter by connector type'),
});
export type DcimFrontPortListQuery = z.infer<typeof DcimFrontPortListQuerySchema>;

export const DcimFrontPortListResponseSchema = createPaginatedResponseSchema(DcimFrontPortSchema);
export type DcimFrontPortListResponse = z.infer<typeof DcimFrontPortListResponseSchema>;

export const DcimRearPortSchema = z.object({
  id: z.string().uuid().describe('Rear port UUID'),
  name: z.string().describe('Rear port name'),
  type: DcimPortTypeSchema.describe('Rear port connector type'),
  positions: z.number().int().describe('Number of front port positions'),
  description: z.string().nullable().describe('Rear port description'),
  deviceId: z.string().uuid().describe('Parent device UUID'),
  device: DeviceRoleSummarySchema.describe('Parent device'),
  frontPorts: z
    .array(
      z.object({
        id: z.string().uuid().describe('Front port UUID'),
        name: z.string().describe('Front port name'),
        rearPortPosition: z.number().int().describe('Position the front port maps to on this rear port'),
      }),
    )
    .describe('Front ports mapped onto this rear port, by position'),
  ...connectionFields,
  tags: z.array(TagSummarySchema).describe('Tags assigned to this rear port'),
  createdAt: z.coerce.date().describe('Creation timestamp'),
  updatedAt: z.coerce.date().describe('Last update timestamp'),
});
export type DcimRearPort = z.infer<typeof DcimRearPortSchema>;

export const DcimRearPortNameSchema = z
  .string()
  .trim()
  .min(1, 'Rear port name is required')
  .max(100, 'Rear port name must be at most 100 characters');

export const CreateDcimRearPortRequestSchema = z.object({
  name: DcimRearPortNameSchema.describe('Rear port name, 1–100 characters once surrounding whitespace is trimmed'),
  type: DcimPortTypeSchema.describe('Rear port connector type'),
  positions: z.number().int().min(1).optional().describe('Number of front port positions'),
  description: z.string().trim().optional().describe('Rear port description'),
  deviceId: z.string().uuid().describe('Parent device UUID'),
});
export type CreateDcimRearPortRequest = z.infer<typeof CreateDcimRearPortRequestSchema>;

export const UpdateDcimRearPortRequestSchema = z.object({
  name: DcimRearPortNameSchema.optional().describe(
    'Rear port name, 1–100 characters once surrounding whitespace is trimmed',
  ),
  type: DcimPortTypeSchema.optional().describe('Rear port connector type'),
  positions: z.number().int().min(1).optional().describe('Number of front port positions'),
  description: z.string().trim().nullable().optional().describe('Rear port description'),
});
export type UpdateDcimRearPortRequest = z.infer<typeof UpdateDcimRearPortRequestSchema>;

export const DcimRearPortListQuerySchema = PaginationQuerySchema.extend({
  ...portListFilterFields,
  type: DcimPortTypeSchema.optional().describe('Filter by connector type'),
});
export type DcimRearPortListQuery = z.infer<typeof DcimRearPortListQuerySchema>;

export const DcimRearPortListResponseSchema = createPaginatedResponseSchema(DcimRearPortSchema);
export type DcimRearPortListResponse = z.infer<typeof DcimRearPortListResponseSchema>;
