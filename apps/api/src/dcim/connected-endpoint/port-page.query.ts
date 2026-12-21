import { BadRequestException } from '@nestjs/common';
import {
  ActiveRecordRegistry,
  rawConditions,
  rawOrderBy,
  rawPageBounds,
  rawTable,
  type RawIdPage,
} from '@repo/active-record';
import { Prisma, type PrismaClient } from '@repo/database';
import type { PaginatedResult, PaginationConfig, PaginationQuery } from '@repo/database/pagination';
import { buildPaginatedResponse } from '@repo/database/pagination';
import {
  filterPills,
  holds,
  PORT_DEVICE_JOINS,
  PORT_RELATION_ALIASES,
  portCablePredicates,
  portPillConditions,
  type PortTable,
} from '@repo/device-domain';
import { taggedObjectIds } from '@repo/tags';
import type { FilterPill } from '@repo/utils';

export interface PortListFilters {
  rackId?: string;
  cabled?: boolean;
  connected?: boolean;
  occupied?: boolean;
  tagId?: string[];
}

export type PortListQuery = PaginationQuery & PortListFilters;

type KindConditions = (pills: FilterPill[]) => Prisma.Sql[];

function filterConditions(port: PortTable, filters: PortListQuery, pills: FilterPill[]): Prisma.Sql[] {
  const { cabled, connected, occupied } = portCablePredicates(port);
  const conditions = portPillConditions(port, pills);
  if (filters.rackId) {
    conditions.push(
      Prisma.sql`EXISTS (SELECT 1 FROM "DeviceRackAssignment" ra WHERE ra."deviceId" = d."id" AND ra."rackId" = ${filters.rackId} AND ra."deletedAt" IS NULL)`,
    );
  }
  if (filters.cabled !== undefined) conditions.push(holds(filters.cabled, cabled));
  if (filters.connected !== undefined) conditions.push(holds(filters.connected, connected));
  if (filters.occupied !== undefined) conditions.push(holds(filters.occupied, occupied));
  if (filters.tagId?.length) {
    conditions.push(Prisma.sql`p."id" IN (${taggedObjectIds(port.tagObjectType, filters.tagId)})`);
  }
  return conditions;
}

// Raw SQL: cable and tag membership are subqueries over polymorphic termination ids that Prisma cannot join to a
// port, and a popular tag is past the IN-list bind-parameter limit. Pins mirror the records' device.supplierId policy.
export async function listPortPage(
  client: Pick<PrismaClient, '$queryRaw'>,
  port: PortTable,
  supplierId: string,
  query: PortListQuery,
  config: PaginationConfig,
  kindConditions: KindConditions = () => [],
): Promise<RawIdPage> {
  const pills = filterPills(query);
  const conditions = [
    Prisma.sql`d."supplierId" = ${supplierId}`,
    ...(port.softDeleted ? [Prisma.sql`p."deletedAt" IS NULL`] : []),
    ...rawConditions('p', query, config, PORT_RELATION_ALIASES),
    ...filterConditions(port, query, pills),
    ...kindConditions(pills),
  ];
  const from = Prisma.sql`FROM ${rawTable(port.table)} p JOIN "Device" d ON d."id" = p."deviceId" ${PORT_DEVICE_JOINS} WHERE ${Prisma.join(conditions, ' AND ')}`;

  const [rows, counts] = await Promise.all([
    client.$queryRaw<Array<{ id: string }>>(
      Prisma.sql`SELECT p."id" ${from} ${rawOrderBy('p', query, config, port.defaultLeadingSort)} ${rawPageBounds(query, config)}`,
    ),
    client.$queryRaw<Array<{ count: number }>>(Prisma.sql`SELECT count(*)::int AS "count" ${from}`),
  ]);

  return { ids: rows.map((row) => row.id), totalItems: counts[0]?.count ?? 0 };
}

/** Pages one port kind through the raw query, then re-reads that page through the record's scoped finder, in order. */
export async function listPortRecords<R extends { data: { id?: string } }>(
  port: PortTable,
  query: PortListQuery,
  config: PaginationConfig,
  hydrate: (ids: string[]) => Promise<R[]>,
  kindConditions?: KindConditions,
): Promise<PaginatedResult<R>> {
  const ctx = ActiveRecordRegistry.context;
  if (!ctx) {
    throw new BadRequestException('No active organization in request context');
  }
  const { ids, totalItems } = await listPortPage(
    ActiveRecordRegistry.client,
    port,
    ctx.organizationId,
    query,
    config,
    kindConditions,
  );
  const byId = new Map((await hydrate(ids)).map((record) => [record.data.id, record]));
  const ordered = ids.flatMap((id) => byId.get(id) ?? []);
  return buildPaginatedResponse(ordered, totalItems, query, config.defaultPageSize);
}
