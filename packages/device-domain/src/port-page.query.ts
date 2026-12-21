import { CableTerminationType, InterfaceType, Prisma, TagObjectType } from '@repo/database';
import type { AdvancedFilterFieldConfig, ListFilterFieldSpec, PaginationQuery } from '@repo/database/pagination';
import { parseFiltersString, yesNoWanted } from '@repo/database/pagination';
import { type DcimChangelogTable, FEED_SIDES, type FeedSide, type FilterPill, isFeedSide } from '@repo/utils';

export function filterPills(query: PaginationQuery): FilterPill[] {
  return typeof query.filters === 'string' ? parseFiltersString(query.filters) : [];
}

export function holds(wanted: boolean, predicate: Prisma.Sql): Prisma.Sql {
  return wanted ? predicate : Prisma.sql`NOT ${predicate}`;
}

/** Yes/No pills on a flag no column holds, as `predicate` or its negation. */
export function flagPillConditions(pills: FilterPill[], field: string, predicate: Prisma.Sql): Prisma.Sql[] {
  return pills.flatMap(({ field: pillField, operator, value }) => {
    const wanted = pillField === field ? yesNoWanted(operator, value) : null;
    return wanted === null ? [] : [holds(wanted, predicate)];
  });
}

/** Pills on a computed value: `eq` pills OR together and each `neq` excludes; `predicate` is null for unknown values. */
function valuePillConditions(
  pills: FilterPill[],
  field: string,
  predicate: (value: string) => Prisma.Sql | null,
): Prisma.Sql[] {
  const conditions: Prisma.Sql[] = [];
  const eq: Prisma.Sql[] = [];
  for (const { field: pillField, operator, value } of pills) {
    const condition = pillField === field ? predicate(value) : null;
    if (!condition) continue;
    if (operator === 'eq') eq.push(condition);
    else if (operator === 'neq') conditions.push(Prisma.sql`NOT (${condition})`);
  }
  if (eq.length > 0) conditions.push(Prisma.sql`(${Prisma.join(eq, ' OR ')})`);
  return conditions;
}

/** One port kind's table and the enum values that key its cables and tags. */
export interface PortTable {
  table: DcimChangelogTable;
  terminationType: CableTerminationType;
  tagObjectType: TagObjectType;
  /** Interfaces soft-delete and can be marked connected without a cable; other port kinds do neither. */
  softDeleted?: boolean;
  markConnected?: boolean;
  /** Sorts ahead of natural name when the caller picks no sort. */
  defaultLeadingSort?: Prisma.Sql[];
}

export const CONSOLE_PORT_TABLE: PortTable = {
  table: 'ConsolePort',
  terminationType: CableTerminationType.CONSOLE_PORT,
  tagObjectType: TagObjectType.CONSOLE_PORT,
};

export const CONSOLE_SERVER_PORT_TABLE: PortTable = {
  table: 'ConsoleServerPort',
  terminationType: CableTerminationType.CONSOLE_SERVER_PORT,
  tagObjectType: TagObjectType.CONSOLE_SERVER_PORT,
};

export const POWER_PORT_TABLE: PortTable = {
  table: 'PowerPort',
  terminationType: CableTerminationType.POWER_PORT,
  tagObjectType: TagObjectType.POWER_PORT,
};

export const POWER_OUTLET_TABLE: PortTable = {
  table: 'PowerOutlet',
  terminationType: CableTerminationType.POWER_OUTLET,
  tagObjectType: TagObjectType.POWER_OUTLET,
};

export const FRONT_PORT_TABLE: PortTable = {
  table: 'FrontPort',
  terminationType: CableTerminationType.FRONT_PORT,
  tagObjectType: TagObjectType.FRONT_PORT,
};

export const REAR_PORT_TABLE: PortTable = {
  table: 'RearPort',
  terminationType: CableTerminationType.REAR_PORT,
  tagObjectType: TagObjectType.REAR_PORT,
};

/** The interface types `kind=virtual` covers; drives the kind filter, the default order and the record rules. */
export const VIRTUAL_INTERFACE_TYPES: readonly InterfaceType[] = [InterfaceType.VIRTUAL, InterfaceType.BOND];

const isVirtual = Prisma.sql`COALESCE(p."type"::text IN (${Prisma.join(VIRTUAL_INTERFACE_TYPES)}), false)`;

export const INTERFACE_TABLE: PortTable = {
  table: 'Interface',
  terminationType: CableTerminationType.INTERFACE,
  tagObjectType: TagObjectType.INTERFACE,
  softDeleted: true,
  markConnected: true,
  // Bonds and virtual interfaces lead, the way an operator reads a device's ports.
  defaultLeadingSort: [Prisma.sql`${isVirtual} DESC`],
};

// Each joins on a unique key, so the planner drops every join no pill reads.
export const PORT_DEVICE_JOINS = Prisma.sql`
  LEFT JOIN "Zone" z ON z."id" = d."zoneId"
  LEFT JOIN "DeviceRackAssignment" dra ON dra."deviceId" = d."id" AND dra."deletedAt" IS NULL
  LEFT JOIN "Rack" r ON r."id" = dra."rackId" AND r."deletedAt" IS NULL
  LEFT JOIN "DeviceModel" dm ON dm."id" = d."deviceModelId"
  LEFT JOIN "Switch" s ON s."deviceId" = d."id"`;

export const PORT_RELATION_ALIASES = { device: 'd', zone: 'z', rack: 'r', deviceModel: 'dm', switch: 's' };

export const PORT_PILL_FIELDS: Record<string, AdvancedFilterFieldConfig> = {
  zone: { prismaField: 'zone.name', type: 'string', optionalRelation: true },
  rack: { prismaField: 'rack.name', type: 'string', optionalRelation: true },
  device: { prismaField: 'device.name', type: 'string' },
  deviceRole: { prismaField: 'device.role', type: 'enum' },
  type: { prismaField: 'type', type: 'enum' },
};

export const INTERFACE_PILL_FIELDS: Record<string, AdvancedFilterFieldConfig> = {
  ...PORT_PILL_FIELDS,
  fabric: { prismaField: 'switch.fabric', type: 'string', optionalRelation: true },
  switchRole: { prismaField: 'switch.switchRole', type: 'string', optionalRelation: true },
  deviceModel: { prismaField: 'deviceModel.model', type: 'string', optionalRelation: true },
  linkType: { prismaField: 'linkType', type: 'enum' },
  enabled: { prismaField: 'enabled', type: 'boolean' },
  mgmtOnly: { prismaField: 'mgmtOnly', type: 'boolean' },
};

const FAR_END = Prisma.sql` AND EXISTS (
  SELECT 1 FROM "CableTermination" far WHERE far."cableId" = ct."cableId" AND far."id" <> ct."id"
)`;

// Correlated so each port probes the (terminationType, terminationId) index instead of scanning every cable.
function cabledTo(type: CableTerminationType, farEnd = Prisma.empty): Prisma.Sql {
  return Prisma.sql`EXISTS (
    SELECT 1 FROM "CableTermination" ct
    JOIN "Cable" cab ON cab."id" = ct."cableId" AND cab."deletedAt" IS NULL
    WHERE ct."terminationType" = ${type}::"CableTerminationType" AND ct."terminationId" = p."id"${farEnd}
  )`;
}

/** Cable predicates on port `p`: cabled, cabled to a far end, and cabled or marked connected. */
export function portCablePredicates(port: PortTable) {
  const cabled = cabledTo(port.terminationType);
  return {
    cabled,
    connected: cabledTo(port.terminationType, FAR_END),
    occupied: port.markConnected ? Prisma.sql`(${cabled} OR p."markConnected")` : cabled,
  };
}

const YES_NO_PILL: ListFilterFieldSpec = { type: 'boolean' };

/** Applies each pill field of `readers`, passing its key so the field is named once. */
type PillReaders = Record<string, (pills: FilterPill[], field: string) => Prisma.Sql[]>;

function readPills(readers: PillReaders, pills: FilterPill[]): Prisma.Sql[] {
  return Object.entries(readers).flatMap(([field, read]) => read(pills, field));
}

type PortFlag = keyof ReturnType<typeof portCablePredicates>;

// Keyed like portCablePredicates and the readers below, so a validated pill is always an applied one.
export const PORT_CALLER_PILLS = {
  cabled: YES_NO_PILL,
  connected: YES_NO_PILL,
  occupied: YES_NO_PILL,
} satisfies Record<PortFlag, ListFilterFieldSpec>;

export function portPillConditions(port: PortTable, pills: FilterPill[]): Prisma.Sql[] {
  const predicates = portCablePredicates(port);
  return (Object.keys(PORT_CALLER_PILLS) as PortFlag[]).flatMap((flag) =>
    flagPillConditions(pills, flag, predicates[flag]),
  );
}

export const INTERFACE_HAS_IP = Prisma.sql`EXISTS (
  SELECT 1 FROM "IpAddress" ip WHERE ip."interfaceId" = p."id" AND ip."deletedAt" IS NULL
)`;

const INTERFACE_KIND_CONDITIONS = { physical: Prisma.sql`NOT ${isVirtual}`, virtual: isVirtual };
export const INTERFACE_KINDS = Object.keys(INTERFACE_KIND_CONDITIONS) as Array<keyof typeof INTERFACE_KIND_CONDITIONS>;

export function interfaceKindCondition(kind: string): Prisma.Sql | null {
  return Object.prototype.hasOwnProperty.call(INTERFACE_KIND_CONDITIONS, kind)
    ? INTERFACE_KIND_CONDITIONS[kind as keyof typeof INTERFACE_KIND_CONDITIONS]
    : null;
}

const INTERFACE_PILL_READERS = {
  kind: (pills, field) => valuePillConditions(pills, field, interfaceKindCondition),
  hasIp: (pills, field) => flagPillConditions(pills, field, INTERFACE_HAS_IP),
} satisfies PillReaders;

export const INTERFACE_CALLER_PILLS = {
  ...PORT_CALLER_PILLS,
  kind: { type: 'enum', allowedValues: INTERFACE_KINDS },
  hasIp: YES_NO_PILL,
} satisfies Record<PortFlag | keyof typeof INTERFACE_PILL_READERS, ListFilterFieldSpec>;

export function interfacePillConditions(pills: FilterPill[]): Prisma.Sql[] {
  return readPills(INTERFACE_PILL_READERS, pills);
}

const FEED_SIDE_PILL = 'feedSide';

export const FEED_SIDE_CALLER_PILLS = {
  ...PORT_CALLER_PILLS,
  [FEED_SIDE_PILL]: { type: 'enum', allowedValues: FEED_SIDES },
} satisfies Record<PortFlag | typeof FEED_SIDE_PILL, ListFilterFieldSpec>;

/** Feed side pills, matched through `sideIs` since the side is read from labels rather than stored. */
export function feedSidePillConditions(pills: FilterPill[], sideIs: (side: FeedSide) => Prisma.Sql): Prisma.Sql[] {
  return valuePillConditions(pills, FEED_SIDE_PILL, (value) => (isFeedSide(value) ? sideIs(value) : null));
}
