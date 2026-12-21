import { containsPattern, rawPage } from '@repo/active-record';
import {
  type Cable,
  CABLE_ENDS,
  type CableSide,
  type CableTerminationType,
  type CircuitTerminationSide,
  type DeviceRole,
  type InterfaceType,
  ownedCableIds,
  Prisma,
  type PrismaClient,
} from '@repo/database';
import {
  createPaginationConfig,
  type ListFilterFieldSpec,
  type PaginatedResult,
  type PaginationQuery,
  parseFiltersString,
} from '@repo/database/pagination';

const FLAGS: Record<string, boolean> = { Yes: true, No: false };
const FLAG_PILL: ListFilterFieldSpec = { type: 'enum', allowedValues: Object.keys(FLAGS) };

// Keyed like CABLE_PILLS, which applies them, so a validated pill is always an applied one.
const CABLE_CALLER_PILLS = {
  zone: { type: 'enum' },
  rack: { type: 'enum' },
  device: { type: 'string' },
  unterminated: FLAG_PILL,
  typeMismatch: FLAG_PILL,
} satisfies Record<keyof typeof CABLE_PILLS, ListFilterFieldSpec>;

// Search and the zone, rack, device and flag pills match a cable's ends; `cableListConditions` owns those.
export const cablePaginationConfig = createPaginationConfig<
  'label' | 'description' | 'status' | 'type' | 'length' | 'createdAt' | 'updatedAt'
>({
  searchableFields: ['label', 'description'],
  filterFields: { status: 'status', type: 'type' },
  sortableFields: {
    label: { field: 'label', nullsLast: true },
    status: 'status',
    type: 'type',
    length: { field: 'length', nullsLast: true },
    createdAt: 'createdAt',
    updatedAt: 'updatedAt',
  },
  defaultSort: [{ field: 'label', direction: 'asc' }],
  defaultPageSize: 50,
  advancedFilterFields: {
    type: { prismaField: 'type', type: 'enum' },
    status: { prismaField: 'status', type: 'enum' },
    length: { prismaField: 'length', type: 'number' },
  },
  callerFilterFields: CABLE_CALLER_PILLS,
});

export interface CableListFilters {
  zoneId?: string;
  rackId?: string;
  deviceId?: string;
  unterminated?: boolean;
  typeMismatch?: boolean;
  search?: string;
  filters?: string;
}

// Uncorrelated `IN` subqueries: Postgres runs each once as a hashed subplan instead of once per cable row.
function endsWhere(cable: Prisma.Sql, joins: Prisma.Sql, predicate: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`${cable} IN (SELECT e."cableId" FROM ${CABLE_ENDS} e ${joins} WHERE ${predicate})`;
}

const DEVICE_JOIN = Prisma.sql`JOIN "Device" d ON d.id = e."deviceId"`;
const RACK_JOIN = Prisma.sql`JOIN "DeviceRackAssignment" ra ON ra."deviceId" = e."deviceId" AND ra."deletedAt" IS NULL`;

function unterminated(cable: Prisma.Sql, holds: boolean): Prisma.Sql {
  const twoEnded = Prisma.sql`SELECT "cableId" FROM "CableTermination" GROUP BY "cableId" HAVING count(*) >= 2`;
  return holds ? Prisma.sql`${cable} NOT IN (${twoEnded})` : Prisma.sql`${cable} IN (${twoEnded})`;
}

// Same rule as cableTypeMismatch: both ends are interfaces of different types.
function typeMismatch(cable: Prisma.Sql, holds: boolean): Prisma.Sql {
  const mismatched = Prisma.sql`
    SELECT ta."cableId" FROM "CableTermination" ta
    JOIN "Interface" ia ON ia.id = ta."terminationId"
    JOIN "CableTermination" tb ON tb."cableId" = ta."cableId" AND tb."cableSide" = 'B' AND tb."terminationType" = 'INTERFACE'
    JOIN "Interface" ib ON ib.id = tb."terminationId"
    WHERE ta."cableSide" = 'A' AND ta."terminationType" = 'INTERFACE' AND ia.type <> ib.type
  `;
  return holds ? Prisma.sql`${cable} IN (${mismatched})` : Prisma.sql`${cable} NOT IN (${mismatched})`;
}

function ilike(column: Prisma.Sql, text: string): Prisma.Sql {
  return Prisma.sql`${column} ILIKE ${containsPattern(text)} ESCAPE '\\'`;
}

const named = (column: Prisma.Sql, value: string) => Prisma.sql`lower(${column}) = ${value.toLowerCase()}`;

function flagPill(condition: (cable: Prisma.Sql, holds: boolean) => Prisma.Sql) {
  return (cable: Prisma.Sql, value: string) => {
    const flag = FLAGS[value];
    return flag === undefined ? null : condition(cable, flag);
  };
}

// `eq` compares names case-insensitively; the flags take `Yes` or `No`.
const CABLE_PILLS = {
  zone: (cable: Prisma.Sql, value: string) =>
    endsWhere(cable, Prisma.sql`${DEVICE_JOIN} JOIN "Zone" z ON z.id = d."zoneId"`, named(Prisma.sql`z.name`, value)),
  rack: (cable: Prisma.Sql, value: string) =>
    endsWhere(
      cable,
      Prisma.sql`${RACK_JOIN} JOIN "Rack" r ON r.id = ra."rackId" AND r."deletedAt" IS NULL`,
      named(Prisma.sql`r.name`, value),
    ),
  device: (cable: Prisma.Sql, value: string) => endsWhere(cable, DEVICE_JOIN, named(Prisma.sql`d.name`, value)),
  unterminated: flagPill(unterminated),
  typeMismatch: flagPill(typeMismatch),
};

function pillCondition(cable: Prisma.Sql, field: string, value: string): Prisma.Sql | null {
  return Object.prototype.hasOwnProperty.call(CABLE_PILLS, field)
    ? CABLE_PILLS[field as keyof typeof CABLE_PILLS](cable, value)
    : null;
}

/** Pills over the termination-derived fields, with paginateQuery's semantics: `eq` pills on one field OR together. */
function pillConditions(cable: Prisma.Sql, filters: string): Prisma.Sql[] {
  const conditions: Prisma.Sql[] = [];
  const eqByField = new Map<string, Prisma.Sql[]>();
  for (const { field, operator, value } of parseFiltersString(filters)) {
    if (operator === 'contains' && field === 'device') {
      conditions.push(endsWhere(cable, DEVICE_JOIN, ilike(Prisma.sql`d.name`, value)));
      continue;
    }
    const condition = pillCondition(cable, field, value);
    if (!condition) continue;
    if (operator === 'neq') conditions.push(Prisma.sql`NOT (${condition})`);
    else if (operator === 'eq') eqByField.set(field, [...(eqByField.get(field) ?? []), condition]);
  }
  for (const eq of eqByField.values()) conditions.push(Prisma.sql`(${Prisma.join(eq, ' OR ')})`);
  return conditions;
}

/** List predicates over the cable alias; search matches the label, the description, or either end's device name. */
export function cableListConditions(alias: string, filters: CableListFilters): Prisma.Sql[] {
  const cable = Prisma.raw(`${alias}."id"`);
  const conditions: Prisma.Sql[] = [];
  if (filters.deviceId) conditions.push(endsWhere(cable, Prisma.empty, Prisma.sql`e."deviceId" = ${filters.deviceId}`));
  if (filters.zoneId) conditions.push(endsWhere(cable, DEVICE_JOIN, Prisma.sql`d."zoneId" = ${filters.zoneId}`));
  if (filters.rackId) conditions.push(endsWhere(cable, RACK_JOIN, Prisma.sql`ra."rackId" = ${filters.rackId}`));
  if (filters.unterminated !== undefined) conditions.push(unterminated(cable, filters.unterminated));
  if (filters.typeMismatch !== undefined) conditions.push(typeMismatch(cable, filters.typeMismatch));
  if (filters.search) {
    const column = (name: string) => Prisma.raw(`${alias}."${name}"`);
    conditions.push(
      Prisma.sql`(${ilike(column('label'), filters.search)} OR ${ilike(column('description'), filters.search)} OR ${endsWhere(cable, DEVICE_JOIN, ilike(Prisma.sql`d.name`, filters.search))})`,
    );
  }
  if (filters.filters) conditions.push(...pillConditions(cable, filters.filters));
  return conditions;
}

/** One page of cables. `supplierId` null is the admin scope; `within` is a cable id subquery (tag filter, connection kind).
 * Raw SQL: ownership and the termination filters are subqueries over polymorphic port ids, past Prisma's IN-list limit. */
export function listCablePage<T>(
  client: Pick<PrismaClient, '$queryRaw'>,
  supplierId: string | null,
  query: PaginationQuery & CableListFilters,
  toItem: (row: Cable) => T,
  within?: Prisma.Sql,
): Promise<PaginatedResult<T>> {
  const scope = [
    Prisma.sql`c."deletedAt" IS NULL`,
    ...(supplierId === null ? [] : [Prisma.sql`c."id" IN (${ownedCableIds(supplierId)})`]),
    ...cableListConditions('c', query),
    ...(within ? [Prisma.sql`c."id" IN (${within})`] : []),
  ];
  return rawPage(
    client,
    { select: Prisma.sql`SELECT c.*`, from: Prisma.sql`FROM "Cable" c`, alias: 'c', scope },
    { ...query, search: undefined },
    cablePaginationConfig,
    toItem,
  );
}

export interface CableEndRow {
  cableId: string;
  cableSide: CableSide;
  terminationType: CableTerminationType;
  terminationId: string;
  portName: string | null;
  interfaceType: InterfaceType | null;
  interfaceDeletedAt: Date | null;
  deviceId: string | null;
  deviceName: string | null;
  deviceRole: DeviceRole | null;
  deviceDeletedAt: Date | null;
  circuitId: string | null;
  circuitCid: string | null;
  circuitTermSide: CircuitTerminationSide | null;
  organizationId: string | null;
  organizationName: string | null;
  zoneId: string | null;
  zoneName: string | null;
  rackId: string | null;
  rackName: string | null;
}

/** A device port, or a circuit side when `port.type` is `CIRCUIT_TERMINATION`. */
export interface CableEnd {
  port: { id: string; name: string; type: CableTerminationType };
  interfaceType: InterfaceType | null;
  device: { id: string; name: string; role: DeviceRole | null } | null;
  circuit: { id: string; cid: string; termSide: CircuitTerminationSide } | null;
  zone: { id: string; name: string } | null;
  rack: { id: string; name: string } | null;
}

export interface ResolvedCableEnds {
  a: CableEnd | null;
  b: CableEnd | null;
  terminationCount: number;
  typeMismatch: boolean;
}

type InterfaceTyped = Pick<CableEnd, 'interfaceType'> | null | undefined;

export function cableTypeMismatch(a: InterfaceTyped, b: InterfaceTyped): boolean {
  return Boolean(a?.interfaceType && b?.interfaceType && a.interfaceType !== b.interfaceType);
}

const NO_ENDS: ResolvedCableEnds = { a: null, b: null, terminationCount: 0, typeMismatch: false };

function toEnd(row: CableEndRow): CableEnd | null {
  const device =
    row.deviceId && row.deviceName ? { id: row.deviceId, name: row.deviceName, role: row.deviceRole } : null;
  const circuit =
    row.circuitId && row.circuitCid && row.circuitTermSide
      ? { id: row.circuitId, cid: row.circuitCid, termSide: row.circuitTermSide }
      : null;
  if (row.portName === null || (!device && !circuit)) return null;
  return {
    port: { id: row.terminationId, name: row.portName, type: row.terminationType },
    interfaceType: row.interfaceType,
    device,
    circuit,
    zone: row.zoneId && row.zoneName ? { id: row.zoneId, name: row.zoneName } : null,
    rack: row.rackId && row.rackName ? { id: row.rackId, name: row.rackName } : null,
  };
}

/** Every termination of the given cables with its port, device or circuit, organization, zone and rack; null where the port is gone. */
export async function findCableEndRows(
  client: Pick<PrismaClient, '$queryRaw'>,
  cableIds: string[],
): Promise<CableEndRow[]> {
  if (cableIds.length === 0) return [];
  return client.$queryRaw<CableEndRow[]>`
    SELECT e."cableId", e."cableSide", e."terminationType", e."terminationId", e."portName", e."interfaceType",
      e."interfaceDeletedAt",
      d.id AS "deviceId", d.name AS "deviceName", d.role AS "deviceRole", d."deletedAt" AS "deviceDeletedAt",
      circ.id AS "circuitId", circ.cid AS "circuitCid", e."circuitTermSide",
      o.id AS "organizationId", o.name AS "organizationName",
      z.id AS "zoneId", z.name AS "zoneName", r.id AS "rackId", r.name AS "rackName"
    FROM ${CABLE_ENDS} e
    LEFT JOIN "Device" d ON d.id = e."deviceId"
    LEFT JOIN "Circuit" circ ON circ.id = e."circuitId"
    LEFT JOIN "Organization" o ON o.id = COALESCE(d."supplierId", circ."organizationId")
    LEFT JOIN "Zone" z ON z.id = COALESCE(d."zoneId", e."circuitZoneId")
    LEFT JOIN "DeviceRackAssignment" ra ON ra."deviceId" = d.id AND ra."deletedAt" IS NULL
    LEFT JOIN "Rack" r ON r.id = ra."rackId" AND r."deletedAt" IS NULL
    WHERE e."cableId" IN (${Prisma.join(cableIds)})
    ORDER BY e."cableId", e."cableSide"
  `;
}

/** Both ends of each cable resolved to port, device, zone and rack; a termination whose port is gone resolves to null. */
export async function resolveCableEnds(
  client: Pick<PrismaClient, '$queryRaw'>,
  cableIds: string[],
): Promise<(cableId: string) => ResolvedCableEnds> {
  const byCable = new Map<string, ResolvedCableEnds>();
  for (const row of await findCableEndRows(client, cableIds)) {
    const ends = byCable.get(row.cableId) ?? { ...NO_ENDS };
    ends.terminationCount += 1;
    if (row.cableSide === 'A') ends.a = toEnd(row);
    else ends.b = toEnd(row);
    byCable.set(row.cableId, ends);
  }
  for (const ends of byCable.values()) ends.typeMismatch = cableTypeMismatch(ends.a, ends.b);
  return (cableId) => byCable.get(cableId) ?? NO_ENDS;
}

/** A circuit side that ends on a provider network may not be cabled. */
export async function hasProviderNetworkCircuitSide(
  client: Pick<PrismaClient, 'circuitTermination'>,
  terminations: Array<{ terminationType: CableTerminationType; terminationId: string }>,
): Promise<boolean> {
  const ids = terminations.filter((t) => t.terminationType === 'CIRCUIT_TERMINATION').map((t) => t.terminationId);
  if (ids.length === 0) return false;
  const found = await client.circuitTermination.findFirst({
    where: { id: { in: ids }, providerNetworkId: { not: null }, deletedAt: null },
    select: { id: true },
  });
  return Boolean(found);
}

/** Whether any of the given objects of one termination type has a live cable end on it; a soft-deleted cable holds nothing. */
export async function hasCableEnd(
  client: Pick<PrismaClient, 'cableTermination'>,
  terminationType: CableTerminationType,
  ids: string[],
): Promise<boolean> {
  if (ids.length === 0) return false;
  const found = await client.cableTermination.findFirst({
    where: { terminationType, terminationId: { in: ids }, cable: { deletedAt: null } },
    select: { id: true },
  });
  return Boolean(found);
}

/** Which port kinds may sit on the two ends of one cable. */
export const CABLE_TERMINATION_COMPATIBILITY: Record<CableTerminationType, CableTerminationType[]> = {
  CONSOLE_PORT: ['CONSOLE_SERVER_PORT', 'FRONT_PORT', 'REAR_PORT'],
  CONSOLE_SERVER_PORT: ['CONSOLE_PORT', 'FRONT_PORT', 'REAR_PORT'],
  INTERFACE: ['INTERFACE', 'FRONT_PORT', 'REAR_PORT', 'CIRCUIT_TERMINATION'],
  FRONT_PORT: ['CONSOLE_PORT', 'CONSOLE_SERVER_PORT', 'INTERFACE', 'FRONT_PORT', 'REAR_PORT', 'CIRCUIT_TERMINATION'],
  POWER_OUTLET: ['POWER_PORT'],
  POWER_PORT: ['POWER_OUTLET'],
  REAR_PORT: ['CONSOLE_PORT', 'CONSOLE_SERVER_PORT', 'INTERFACE', 'FRONT_PORT', 'REAR_PORT', 'CIRCUIT_TERMINATION'],
  CIRCUIT_TERMINATION: ['INTERFACE', 'FRONT_PORT', 'REAR_PORT', 'CIRCUIT_TERMINATION'],
};
