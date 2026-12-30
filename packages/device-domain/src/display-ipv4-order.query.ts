import { EgressType, Prisma, type PrismaClient } from '@repo/database';

export type SortDirection = 'asc' | 'desc';

/** Direction of a leading `ipv4` (or `ip`) sort term, which no `sortableFields` path can express. */
export function parseIpSortDirection(sort: unknown): SortDirection | undefined {
  if (typeof sort !== 'string') return undefined;
  const [field, direction] = (sort.split(',')[0] ?? '').trim().split(':');
  if (field !== 'ip' && field !== 'ipv4') return undefined;
  return direction === 'desc' ? 'desc' : 'asc';
}

type OrderedPageArgs = {
  where?: Prisma.DeviceWhereInput;
  orderBy?: unknown;
  skip?: number;
  take?: number;
  [arg: string]: unknown;
};

/** A `paginateQuery` delegate for an order Prisma cannot express: `orderPage` picks the page's ids in SQL, then the rows load. */
export function orderedPageDelegate<T extends { id: string }>(
  delegate: { findMany(args: object): Promise<T[]>; count(args: object): Promise<number> },
  findIds: (where: Prisma.DeviceWhereInput) => Promise<{ id: string }[]>,
  orderPage: (ids: string[], skip: number, take: number) => Promise<string[]>,
) {
  return {
    findMany: async ({ where = {}, orderBy: _orderBy, skip = 0, take = 20, ...args }: OrderedPageArgs = {}) => {
      const ids = (await findIds(where)).map((row) => row.id);
      if (ids.length === 0) return [];
      const pageIds = await orderPage(ids, skip, take);
      if (pageIds.length === 0) return [];
      const rows = await delegate.findMany({ ...args, where: { id: { in: pageIds } } });
      const byId = new Map(rows.map((row) => [row.id, row]));
      return pageIds.flatMap((id) => byId.get(id) ?? []);
    },
    count: (args: object = {}) => delegate.count(args),
  };
}

/** SQL twin of `DeviceSpecHelper.ipv4`: change both together, or the column stops sorting by what it shows. */
export async function orderDeviceIdsByDisplayIpv4(
  prisma: Pick<PrismaClient, '$queryRaw'>,
  ids: string[],
  direction: SortDirection,
  skip: number,
  take: number,
): Promise<string[]> {
  if (ids.length === 0) return [];
  const order = Prisma.raw(direction === 'desc' ? 'DESC' : 'ASC');
  // host(): inet compares the network and mask before the host, so mixed masks would not sort by address.
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT d.id
    FROM "Device" d
    LEFT JOIN "Zone" z ON z.id = d."zoneId"
    LEFT JOIN "IpAddress" slot4 ON slot4.id = d."primaryIp4Id" AND slot4."deletedAt" IS NULL
    LEFT JOIN LATERAL (
      SELECT host(COALESCE(nat.address, ip.address))::inet AS sort_ip
      FROM "Interface" i
      JOIN "IpAddress" ip ON ip."interfaceId" = i.id AND ip."deletedAt" IS NULL
      LEFT JOIN "IpAddress" nat ON nat."natInsideId" = ip.id AND nat."deletedAt" IS NULL
      WHERE i."deviceId" = d.id
        AND i."deletedAt" IS NULL
        AND i."mgmtOnly" = false
        AND family(COALESCE(nat.address, ip.address)) = 4
        AND (
          nat.id IS NOT NULL
          OR COALESCE(d."egressType", z."defaultEgressType") IS DISTINCT FROM ${EgressType.NAT}::"EgressType"
        )
      ORDER BY i.name ASC, sort_ip ASC
      LIMIT 1
    ) data_ip ON slot4.id IS NULL
    WHERE d.id = ANY(${ids}::text[])
    ORDER BY COALESCE(host(slot4.address)::inet, data_ip.sort_ip) ${order} NULLS LAST, d.name ASC, d.id ASC
    LIMIT ${take} OFFSET ${skip}
  `;
  return rows.map((row) => row.id);
}
