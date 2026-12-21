import { NotFoundException } from '@nestjs/common';
import { type DeviceRole, ownedCableIds, Prisma, type PrismaClient, TagObjectType } from '@repo/database';
import { cableLabel, ipRangeLabel } from '@repo/utils';
import type { VisibleIds } from './tag-assignment.repository';

export interface TaggedDeviceRow {
  id: string;
  name: string;
  role: DeviceRole | null;
}

export interface TaggableObject {
  id: string;
  name: string;
  /** Supplier for devices and interfaces. */
  organizationId: string | null;
  /** The device itself for DEVICE rows, the parent device for INTERFACE rows. */
  device: TaggedDeviceRow | null;
  zone: { id: string; name: string } | null;
}

/** `organizationId === null` is the admin scope (no tenant pin, soft-delete pins kept); raw client: half the kinds have no record. */
// `findVisible` and `visibleIds` must encode the same predicate: one resolves names, the other counts and pages.
export interface TaggableKind {
  label: string;
  findVisible(prisma: PrismaClient, ids: string[], organizationId: string | null): Promise<TaggableObject[]>;
  /** Subquery of the object ids this scope may see; feeds the scoped assignment counts. */
  visibleIds(organizationId: string | null): Prisma.Sql;
}

const nameSelect = { id: true, name: true } as const;
const deviceSelect = { id: true, name: true, role: true } as const;

function tenantPin(column: string, organizationId: string | null): Prisma.Sql {
  return organizationId === null ? Prisma.empty : Prisma.sql`${Prisma.raw(column)} = ${organizationId} AND `;
}

function orgOwnedIds(table: string, organizationId: string | null, deletedColumn = 'deletedAt'): Prisma.Sql {
  return Prisma.sql`SELECT id FROM ${Prisma.raw(`"${table}"`)} WHERE ${tenantPin('"organizationId"', organizationId)}${Prisma.raw(`"${deletedColumn}"`)} IS NULL`;
}

/** For hard-deleted tables: the tenant pin is the only filter. */
function orgIds(table: string, organizationId: string | null): Prisma.Sql {
  const from = Prisma.sql`SELECT id FROM ${Prisma.raw(`"${table}"`)}`;
  return organizationId === null ? from : Prisma.sql`${from} WHERE "organizationId" = ${organizationId}`;
}

function orgWhere(organizationId: string | null) {
  return organizationId === null ? {} : { organizationId };
}

function bare(rows: Array<{ id: string; name: string; organizationId: string | null }>): TaggableObject[] {
  return rows.map((row) => ({ ...row, device: null, zone: null }));
}

const portSelect = { ...nameSelect, device: { select: { ...deviceSelect, supplierId: true } } } as const;

function portWhere(ids: string[], supplierId: string | null) {
  return { id: { in: ids }, device: { deletedAt: null, ...(supplierId === null ? {} : { supplierId }) } };
}

function portObjects(
  rows: Array<{ id: string; name: string; device: TaggedDeviceRow & { supplierId: string | null } }>,
): TaggableObject[] {
  return rows.map(({ id, name, device: { supplierId: organizationId, ...device } }) => ({
    id,
    name,
    organizationId,
    device,
    zone: null,
  }));
}

/** Ports are scoped through the parent device; only interfaces carry a soft delete of their own. */
function devicePortIds(table: string, supplierId: string | null, softDeleted = false): Prisma.Sql {
  return Prisma.sql`
    SELECT p.id FROM ${Prisma.raw(`"${table}"`)} p JOIN "Device" d ON d.id = p."deviceId"
    WHERE ${tenantPin('d."supplierId"', supplierId)}d."deletedAt" IS NULL${softDeleted ? Prisma.sql` AND p."deletedAt" IS NULL` : Prisma.empty}
  `;
}

export const TAGGABLE_KINDS: Record<TagObjectType, TaggableKind> = {
  [TagObjectType.DEVICE]: {
    label: 'Device',
    findVisible: async (prisma, ids, supplierId) => {
      const rows = await prisma.device.findMany({
        where: { id: { in: ids }, deletedAt: null, ...(supplierId === null ? {} : { supplierId }) },
        select: { ...deviceSelect, supplierId: true, zone: { select: nameSelect } },
      });
      return rows.map(({ id, name, role, supplierId: organizationId, zone }) => ({
        id,
        name,
        organizationId,
        device: { id, name, role },
        zone,
      }));
    },
    visibleIds: (supplierId) =>
      Prisma.sql`SELECT id FROM "Device" WHERE ${tenantPin('"supplierId"', supplierId)}"deletedAt" IS NULL`,
  },
  [TagObjectType.INTERFACE]: {
    label: 'Interface',
    findVisible: async (prisma, ids, supplierId) =>
      portObjects(
        await prisma.interface.findMany({
          where: { ...portWhere(ids, supplierId), deletedAt: null },
          select: portSelect,
        }),
      ),
    visibleIds: (supplierId) => devicePortIds('Interface', supplierId, true),
  },
  [TagObjectType.PREFIX]: {
    label: 'Prefix',
    // `Prefix.prefix` is an Unsupported("cidr") column, unreadable through the Prisma client.
    findVisible: async (prisma, ids, organizationId) => {
      if (ids.length === 0) return [];
      const rows = await prisma.$queryRaw<
        Array<{
          id: string;
          name: string;
          organizationId: string | null;
          zoneId: string | null;
          zoneName: string | null;
        }>
      >`
        SELECT p.id, p.prefix::text AS name, p."organizationId", z.id AS "zoneId", z.name AS "zoneName"
        FROM "Prefix" p LEFT JOIN "Zone" z ON z.id = p."zoneId"
        WHERE p.id IN (${Prisma.join(ids)}) AND ${tenantPin('p."organizationId"', organizationId)}p."deletedAt" IS NULL
      `;
      return rows.map(({ zoneId, zoneName, ...row }) => ({
        ...row,
        device: null,
        zone: zoneId && zoneName ? { id: zoneId, name: zoneName } : null,
      }));
    },
    visibleIds: (organizationId) => orgOwnedIds('Prefix', organizationId),
  },
  [TagObjectType.VLAN]: {
    label: 'VLAN',
    findVisible: async (prisma, ids, organizationId) =>
      bare(
        await prisma.vlan.findMany({
          where: { id: { in: ids }, deletedAt: null, ...orgWhere(organizationId) },
          select: { ...nameSelect, organizationId: true },
        }),
      ),
    visibleIds: (organizationId) => orgOwnedIds('Vlan', organizationId),
  },
  [TagObjectType.VRF]: {
    label: 'VRF',
    findVisible: async (prisma, ids, organizationId) =>
      bare(
        await prisma.vrf.findMany({
          where: { id: { in: ids }, deletedAt: null, ...orgWhere(organizationId) },
          select: { ...nameSelect, organizationId: true },
        }),
      ),
    visibleIds: (organizationId) => orgOwnedIds('Vrf', organizationId),
  },
  [TagObjectType.IP_ADDRESS]: {
    label: 'IP address',
    findVisible: async (prisma, ids, organizationId) => {
      const rows = await prisma.ipAddress.findMany({
        where: { id: { in: ids }, deletedAt: null, ...orgWhere(organizationId) },
        select: { id: true, address: true, organizationId: true },
      });
      return bare(rows.map(({ id, address, organizationId }) => ({ id, name: address, organizationId })));
    },
    visibleIds: (organizationId) => orgOwnedIds('IpAddress', organizationId),
  },
  [TagObjectType.ZONE]: {
    label: 'Zone',
    findVisible: async (prisma, ids, organizationId) =>
      bare(
        await prisma.zone.findMany({
          where: { id: { in: ids }, deletedAt: null, ...orgWhere(organizationId) },
          select: { ...nameSelect, organizationId: true },
        }),
      ),
    visibleIds: (organizationId) => orgOwnedIds('Zone', organizationId),
  },
  [TagObjectType.CLUSTER]: {
    label: 'Cluster',
    findVisible: async (prisma, ids, organizationId) => {
      const rows = await prisma.cluster.findMany({
        where: { id: { in: ids }, dateDeleted: null, ...orgWhere(organizationId) },
        select: { ...nameSelect, organizationId: true, zone: { select: nameSelect } },
      });
      return rows.map((row) => ({ ...row, device: null }));
    },
    visibleIds: (organizationId) => orgOwnedIds('Cluster', organizationId, 'dateDeleted'),
  },
  [TagObjectType.CONSOLE_PORT]: {
    label: 'Console port',
    findVisible: async (prisma, ids, supplierId) =>
      portObjects(await prisma.consolePort.findMany({ where: portWhere(ids, supplierId), select: portSelect })),
    visibleIds: (supplierId) => devicePortIds('ConsolePort', supplierId),
  },
  [TagObjectType.CONSOLE_SERVER_PORT]: {
    label: 'Console server port',
    findVisible: async (prisma, ids, supplierId) =>
      portObjects(await prisma.consoleServerPort.findMany({ where: portWhere(ids, supplierId), select: portSelect })),
    visibleIds: (supplierId) => devicePortIds('ConsoleServerPort', supplierId),
  },
  [TagObjectType.POWER_PORT]: {
    label: 'Power port',
    findVisible: async (prisma, ids, supplierId) =>
      portObjects(await prisma.powerPort.findMany({ where: portWhere(ids, supplierId), select: portSelect })),
    visibleIds: (supplierId) => devicePortIds('PowerPort', supplierId),
  },
  [TagObjectType.POWER_OUTLET]: {
    label: 'Power outlet',
    findVisible: async (prisma, ids, supplierId) =>
      portObjects(await prisma.powerOutlet.findMany({ where: portWhere(ids, supplierId), select: portSelect })),
    visibleIds: (supplierId) => devicePortIds('PowerOutlet', supplierId),
  },
  [TagObjectType.FRONT_PORT]: {
    label: 'Front port',
    findVisible: async (prisma, ids, supplierId) =>
      portObjects(await prisma.frontPort.findMany({ where: portWhere(ids, supplierId), select: portSelect })),
    visibleIds: (supplierId) => devicePortIds('FrontPort', supplierId),
  },
  [TagObjectType.REAR_PORT]: {
    label: 'Rear port',
    findVisible: async (prisma, ids, supplierId) =>
      portObjects(await prisma.rearPort.findMany({ where: portWhere(ids, supplierId), select: portSelect })),
    visibleIds: (supplierId) => devicePortIds('RearPort', supplierId),
  },
  [TagObjectType.IP_RANGE]: {
    label: 'IP range',
    findVisible: async (prisma, ids, organizationId) => {
      if (ids.length === 0) return [];
      const rows = await prisma.$queryRaw<
        Array<{
          id: string;
          start: string;
          end: string;
          organizationId: string | null;
          zoneId: string | null;
          zoneName: string | null;
        }>
      >`
        SELECT r.id, host(r.start) AS start, host(r."end") AS "end", r."organizationId", z.id AS "zoneId", z.name AS "zoneName"
        FROM "IpRange" r LEFT JOIN "Zone" z ON z.id = r."zoneId"
        WHERE r.id IN (${Prisma.join(ids)}) AND ${tenantPin('r."organizationId"', organizationId)}r."deletedAt" IS NULL
      `;
      return rows.map(({ id, start, end, organizationId, zoneId, zoneName }) => ({
        id,
        name: ipRangeLabel({ start, end }),
        organizationId,
        device: null,
        zone: zoneId && zoneName ? { id: zoneId, name: zoneName } : null,
      }));
    },
    visibleIds: (organizationId) => orgOwnedIds('IpRange', organizationId),
  },
  [TagObjectType.CABLE]: {
    label: 'Cable',
    // A cable has no owner column; it belongs to the supplier owning every port it lands on.
    findVisible: async (prisma, ids, supplierId) => {
      if (ids.length === 0) return [];
      const rows = await prisma.$queryRaw<Array<{ id: string; label: string | null }>>`
        SELECT c.id, c.label FROM "Cable" c
        WHERE c.id IN (${Prisma.join(ids)}) AND c.id IN (${ownedCableIds(supplierId)})
      `;
      return rows.map((row) => ({
        id: row.id,
        name: cableLabel(row),
        organizationId: supplierId,
        device: null,
        zone: null,
      }));
    },
    visibleIds: (supplierId) => Prisma.sql`SELECT c.id FROM "Cable" c WHERE c.id IN (${ownedCableIds(supplierId)})`,
  },
  [TagObjectType.RACK]: {
    label: 'Rack',
    findVisible: async (prisma, ids, organizationId) => {
      const rows = await prisma.rack.findMany({
        where: { id: { in: ids }, deletedAt: null, ...orgWhere(organizationId) },
        select: { ...nameSelect, organizationId: true, zone: { select: nameSelect } },
      });
      return rows.map((row) => ({ ...row, device: null }));
    },
    visibleIds: (organizationId) => orgOwnedIds('Rack', organizationId),
  },
  [TagObjectType.CIRCUIT]: {
    label: 'Circuit',
    findVisible: async (prisma, ids, organizationId) => {
      const rows = await prisma.circuit.findMany({
        where: { id: { in: ids }, ...orgWhere(organizationId) },
        select: { id: true, cid: true, organizationId: true },
      });
      return bare(rows.map(({ id, cid, organizationId }) => ({ id, name: cid, organizationId })));
    },
    visibleIds: (organizationId) => orgIds('Circuit', organizationId),
  },
};

/** Per-kind visible-id subqueries for this scope; what `attachCounts` groups over. */
export function visibleObjectIds(organizationId: string | null): VisibleIds {
  return (objectType) => TAGGABLE_KINDS[objectType].visibleIds(organizationId);
}

/** Predicate over the `ta` alias: the assignment's object is visible in this scope, narrowed to one type when given. */
export function visibleAssignments(organizationId: string | null, objectType?: TagObjectType): Prisma.Sql {
  const types: TagObjectType[] = objectType ? [objectType] : Object.values(TagObjectType);
  return Prisma.join(
    types.map(
      (type) =>
        Prisma.sql`(ta."objectType" = ${type}::"TagObjectType" AND ta."objectId" IN (${TAGGABLE_KINDS[type].visibleIds(organizationId)}))`,
    ),
    ' OR ',
  );
}

/** The visible object behind one assignment key, or 404 when the scope cannot see it. */
export async function requireTaggable(
  prisma: PrismaClient,
  objectType: TagObjectType,
  objectId: string,
  organizationId: string | null,
): Promise<TaggableObject> {
  const kind = TAGGABLE_KINDS[objectType];
  const [target] = await kind.findVisible(prisma, [objectId], organizationId);
  if (!target) throw new NotFoundException(`${kind.label} not found`);
  return target;
}

/** Resolves a page of assignment keys to their visible objects, keyed `${objectType}:${objectId}`; invisible rows are absent. */
export async function resolveTaggedObjects(
  prisma: PrismaClient,
  rows: ReadonlyArray<{ objectType: TagObjectType; objectId: string }>,
  organizationId: string | null,
): Promise<Map<string, TaggableObject>> {
  const idsByType = new Map<TagObjectType, string[]>();
  for (const { objectType, objectId } of rows) {
    idsByType.set(objectType, [...(idsByType.get(objectType) ?? []), objectId]);
  }
  const objects = new Map<string, TaggableObject>();
  await Promise.all(
    [...idsByType].map(async ([objectType, ids]) => {
      for (const object of await TAGGABLE_KINDS[objectType].findVisible(prisma, ids, organizationId)) {
        objects.set(`${objectType}:${object.id}`, object);
      }
    }),
  );
  return objects;
}
