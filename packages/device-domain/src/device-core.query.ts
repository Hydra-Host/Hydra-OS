import type { DeviceCore, DeviceCounts, DeviceListFilters, TagSummary } from '@repo/api-client';
import {
  type CableTerminationType,
  type Device,
  type DeviceModel,
  DeviceRole,
  DeviceStatus,
  EgressType,
  Prisma,
  type PrismaClient,
  RackFace,
  TagObjectType,
  type Zone,
} from '@repo/database';
import {
  type AdvancedFilterFieldConfig,
  createPaginationConfig,
  type ModelFieldPaths,
  parseFiltersString,
} from '@repo/database/pagination';
import { z } from 'zod';
import type { PortRef } from './cable-far-end.query';
import {
  devicePrimaryIps,
  devicePrimaryIpsInclude,
  DevicePrimaryIpsRowSchema,
  NameRowSchema,
  nameSelect,
} from './device-primary-ips';

// every zone select feeding DeviceSpecHelper spreads this so the effective egress fallback is never missing
export const deviceZoneSelect = {
  id: true,
  name: true,
  uuidSuffix: true,
  defaultEgressType: true,
} satisfies Prisma.ZoneSelect;

export const DeviceZoneRowSchema = NameRowSchema.extend({
  uuidSuffix: z.string().nullable(),
  region: NameRowSchema.nullable(),
  // optional: reads that don't select it treat the device as unclassified
  defaultEgressType: z.nativeEnum(EgressType).optional(),
});

/** Assignments that count: not soft deleted themselves. */
export const liveRackAssignment = { deletedAt: null } satisfies Prisma.DeviceRackAssignmentWhereInput;

export const noLiveRackAssignment = {
  NOT: { rackAssignment: { is: liveRackAssignment } },
} satisfies Prisma.DeviceWhereInput;

export const deviceCoreInclude = {
  ...devicePrimaryIpsInclude,
  zone: { select: { ...deviceZoneSelect, region: nameSelect } },
  supplier: nameSelect,
  deviceModel: { select: { id: true, manufacturer: nameSelect, model: true, heightU: true } },
  rackAssignment: {
    where: liveRackAssignment,
    select: { position: true, face: true, heightU: true, rack: nameSelect },
  },
  _count: {
    select: {
      interfaces: { where: { deletedAt: null } },
      consolePorts: true,
      consoleServerPorts: true,
      powerPorts: true,
      powerOutlets: true,
      frontPorts: true,
      rearPorts: true,
    },
  },
} satisfies Prisma.DeviceInclude;

export const DeviceCoreRowSchema = DevicePrimaryIpsRowSchema.extend({
  status: z.nativeEnum(DeviceStatus),
  systemSerial: z.string().nullable(),
  chassisSerial: z.string().nullable(),
  serial: z.string().nullable(),
  assetTag: z.string().nullable(),
  description: z.string().nullable(),
  zone: DeviceZoneRowSchema.nullable(),
  supplier: NameRowSchema.nullable(),
  deviceModel: z
    .object({ id: z.string(), manufacturer: NameRowSchema, model: z.string(), heightU: z.number().nullable() })
    .nullable(),
  rackAssignment: z
    .object({
      position: z
        .custom<Prisma.Decimal | number>((value) => typeof value === 'number' || Prisma.Decimal.isDecimal(value))
        .nullable(),
      face: z.nativeEnum(RackFace),
      heightU: z.number(),
      rack: NameRowSchema,
    })
    .nullable(),
  _count: z.object({
    interfaces: z.number(),
    consolePorts: z.number(),
    consoleServerPorts: z.number(),
    powerPorts: z.number(),
    powerOutlets: z.number(),
    frontPorts: z.number(),
    rearPorts: z.number(),
  }),
});
export type DeviceCoreRow = z.infer<typeof DeviceCoreRowSchema>;

export function presentRackAssignment(rackAssignment: DeviceCoreRow['rackAssignment']): DeviceCore['rackAssignment'] {
  return (
    rackAssignment && {
      rack: { id: rackAssignment.rack.id, name: rackAssignment.rack.name },
      position: rackAssignment.position === null ? null : Number(rackAssignment.position),
      face: rackAssignment.face,
      heightU: rackAssignment.heightU,
    }
  );
}

export function presentDeviceCore(row: DeviceCoreRow, tags: TagSummary[], cables: number): DeviceCore {
  const { zone, rackAssignment, deviceModel, _count: count } = row;
  const counts: DeviceCounts = {
    interfaces: count.interfaces,
    consolePorts: count.consolePorts,
    consoleServerPorts: count.consoleServerPorts,
    powerPorts: count.powerPorts,
    powerOutlets: count.powerOutlets,
    frontPorts: count.frontPorts,
    rearPorts: count.rearPorts,
    cables,
  };
  return {
    status: row.status,
    serial: row.systemSerial || row.serial || null,
    systemSerial: row.systemSerial,
    chassisSerial: row.chassisSerial,
    assetTag: row.assetTag,
    description: row.description,
    zone: zone && {
      id: zone.id,
      name: zone.name,
      uuidSuffix: zone.uuidSuffix,
      region: zone.region && { id: zone.region.id, name: zone.region.name },
    },
    rackAssignment: presentRackAssignment(rackAssignment),
    deviceModel: deviceModel && {
      id: deviceModel.id,
      manufacturer: { id: deviceModel.manufacturer.id, name: deviceModel.manufacturer.name },
      model: deviceModel.model,
      heightU: deviceModel.heightU,
    },
    supplier: row.supplier && { id: row.supplier.id, name: row.supplier.name },
    ...devicePrimaryIps(row),
    tags,
    counts,
  };
}

const deviceListPaginationFields = {
  searchableFields: ['name', 'nickname', 'systemSerial', 'serial', 'assetTag', 'description'],
  sortableFields: {
    name: 'name',
    status: 'status',
    zone: 'zone.name',
    model: 'deviceModel.model',
    createdAt: 'createdAt',
    updatedAt: 'updatedAt',
  },
  defaultSort: [{ field: 'name', direction: 'asc' }],
  defaultPageSize: 50,
} satisfies Parameters<typeof createPaginationConfig<DeviceListField>>[0];

export const deviceListPills = {
  zone: { prismaField: 'zone.name', type: 'string', optionalRelation: true },
  rack: {
    prismaField: 'rackAssignment.rack.name',
    type: 'string',
    optionalRelation: true,
    relationLiveWhere: liveRackAssignment,
  },
  model: { prismaField: 'deviceModel.model', type: 'string', optionalRelation: true },
  manufacturer: { prismaField: 'deviceModel.manufacturer.name', type: 'string', optionalRelation: true },
  status: { prismaField: 'status', type: 'enum', allowedValues: Object.values(DeviceStatus) },
  unracked: { prismaField: 'rackAssignment', type: 'absent', relationLiveWhere: liveRackAssignment },
} satisfies Record<string, AdvancedFilterFieldConfig>;

type DeviceListField = ModelFieldPaths<Device, { zone: Zone; deviceModel: DeviceModel }>;

// Device.name sorts naturally through its column collation.
export const deviceListPaginationConfig = createPaginationConfig<DeviceListField>({
  ...deviceListPaginationFields,
  advancedFilterFields: deviceListPills,
});

export const switchListPaginationConfig = createPaginationConfig<DeviceListField>({
  ...deviceListPaginationFields,
  advancedFilterFields: {
    ...deviceListPills,
    switchRole: { prismaField: 'switch.switchRole', type: 'string', optionalRelation: true },
    fabric: { prismaField: 'switch.fabric', type: 'string', optionalRelation: true },
  },
});

// The zone controller list documents its zone filter under the response's `zoneName` and `datacenterName`
// names; unknown filter fields are dropped silently, so without these the filter is a no-op.
export const bridgeListPaginationConfig = createPaginationConfig<DeviceListField>({
  ...deviceListPaginationFields,
  advancedFilterFields: {
    ...deviceListPills,
    zoneName: deviceListPills.zone,
    datacenterName: deviceListPills.zone,
  },
});

export function deviceListWhere(filters: DeviceListFilters): Prisma.DeviceWhereInput {
  const where: Prisma.DeviceWhereInput = {};
  if (filters.zoneId) where.zoneId = filters.zoneId;
  if (filters.status) where.status = filters.status;
  if (filters.deviceModelId) where.deviceModelId = filters.deviceModelId;
  if (filters.manufacturer)
    where.deviceModel = { manufacturer: { name: { equals: filters.manufacturer, mode: 'insensitive' } } };
  if (filters.rackId) where.rackAssignment = { is: { rackId: filters.rackId, ...liveRackAssignment } };
  else if (filters.unracked === false) where.rackAssignment = { is: liveRackAssignment };
  else if (filters.unracked === true) Object.assign(where, noLiveRackAssignment);
  return where;
}

type LocationFilters = Pick<DeviceListFilters, 'zoneId' | 'rackId' | 'deviceModelId' | 'manufacturer' | 'unracked'>;

/** Whether a list query narrows by a shared device param or by one of `pills` in its filter string. */
export function narrowsByDeviceFilters(
  query: LocationFilters & { filters?: string },
  pills: readonly string[] = Object.keys(deviceListPills),
): boolean {
  if (query.zoneId || query.rackId || query.deviceModelId || query.manufacturer || query.unracked !== undefined)
    return true;
  return parseFiltersString(query.filters ?? '').some(({ field }) => pills.includes(field));
}

const CABLED_PORT_TABLES = {
  interfaces: ['Interface', 'INTERFACE'],
  consolePorts: ['ConsolePort', 'CONSOLE_PORT'],
  consoleServerPorts: ['ConsoleServerPort', 'CONSOLE_SERVER_PORT'],
  powerPorts: ['PowerPort', 'POWER_PORT'],
  powerOutlets: ['PowerOutlet', 'POWER_OUTLET'],
  frontPorts: ['FrontPort', 'FRONT_PORT'],
  rearPorts: ['RearPort', 'REAR_PORT'],
} as const satisfies Record<
  keyof typeof deviceCoreInclude._count.select,
  readonly [Prisma.ModelName, CableTerminationType]
>;

type CabledPortRelation = keyof typeof CABLED_PORT_TABLES;

function isCabledPortRelation(key: string): key is CabledPortRelation {
  return Object.hasOwn(CABLED_PORT_TABLES, key);
}

const CABLED_PORT_RELATIONS = Object.keys(CABLED_PORT_TABLES).filter(isCabledPortRelation);

export interface DeviceLocalPort extends PortRef {
  name: string;
}

/** Every cable-terminable port of a device, in relation order. A device read that omits a port relation fails to compile here. */
export function deviceLocalPorts(
  device: Readonly<Record<CabledPortRelation, ReadonlyArray<{ id: string; name: string }>>>,
): DeviceLocalPort[] {
  return CABLED_PORT_RELATIONS.flatMap((relation) => {
    const [, terminationType] = CABLED_PORT_TABLES[relation];
    return device[relation].map(({ id, name }) => ({ terminationType, terminationId: id, name }));
  });
}

/** Cables with a termination on each device; devices with none are absent from the map. */
export async function deviceCableCounts(
  prisma: Pick<PrismaClient, '$queryRaw'>,
  deviceIds: string[],
): Promise<Map<string, number>> {
  if (deviceIds.length === 0) return new Map();
  const ids = Prisma.join(deviceIds);
  // Start from each port table's deviceId index; filtering the CABLE_ENDS view would scan every termination.
  const ports = Prisma.join(
    Object.values(CABLED_PORT_TABLES).map(
      ([table, type]) =>
        Prisma.sql`SELECT p.id, p."deviceId", ${type}::"CableTerminationType" AS type FROM ${Prisma.raw(`"${table}"`)} p WHERE p."deviceId" IN (${ids})`,
    ),
    ' UNION ALL ',
  );
  const rows = await prisma.$queryRaw<{ deviceId: string; cables: bigint }[]>`
    SELECT p."deviceId", count(DISTINCT t."cableId") AS cables
    FROM (${ports}) p
    JOIN "CableTermination" t ON t."terminationType" = p.type AND t."terminationId" = p.id
    JOIN "Cable" c ON c.id = t."cableId" AND c."deletedAt" IS NULL
    GROUP BY p."deviceId"`;
  return new Map(rows.map((row) => [row.deviceId, Number(row.cables)]));
}

export interface DeviceCoreExtras {
  tags: TagSummary[];
  cables: number;
}

/** Tags and cable counts for a page of devices, two queries regardless of page size. */
export async function loadDeviceCoreExtras(
  prisma: Pick<PrismaClient, '$queryRaw'>,
  tagAssignments: { tagsByObject(objectType: TagObjectType, ids: string[]): Promise<Map<string, TagSummary[]>> },
  deviceIds: string[],
): Promise<(deviceId: string) => DeviceCoreExtras> {
  const [tags, cables] = await Promise.all([
    tagAssignments.tagsByObject(TagObjectType.DEVICE, deviceIds),
    deviceCableCounts(prisma, deviceIds),
  ]);
  return (deviceId) => ({ tags: tags.get(deviceId) ?? [], cables: cables.get(deviceId) ?? 0 });
}

export interface DeviceRoleCount {
  role: DeviceRole | null;
  count: number;
}

const ROLE_ORDER = Object.values(DeviceRole);

function roleOrder(role: DeviceRole | null): number {
  return role === null ? ROLE_ORDER.length : ROLE_ORDER.indexOf(role);
}

/** Live devices matching `where`, counted per role in role order; feeds the per-role count cards. */
export async function deviceCountsByRole(
  prisma: Pick<PrismaClient, 'device'>,
  where: Prisma.DeviceWhereInput,
): Promise<DeviceRoleCount[]> {
  const groups = await prisma.device.groupBy({
    by: ['role'],
    where: { ...where, deletedAt: null },
    _count: { _all: true },
  });
  return groups
    .map((group) => ({ role: group.role, count: group._count._all }))
    .sort((a, b) => roleOrder(a.role) - roleOrder(b.role));
}
