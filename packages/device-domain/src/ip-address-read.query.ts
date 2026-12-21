import type { IpAddressRead, IpStatus } from '@repo/api-client';
import { Prisma, type DeviceRole, type PrismaClient } from '@repo/database';

const SMALLEST_PREFIX_CONTAINING_IP = Prisma.sql`
  FROM "Prefix" c
  WHERE c."organizationId" = ip."organizationId"
    AND c."deletedAt" IS NULL
    AND c."vrfId" IS NOT DISTINCT FROM ip."vrfId"
    AND c.prefix >>= ip.address
  ORDER BY masklen(c.prefix) DESC
  LIMIT 1`;

// The containment lookups sit in the select list, so Postgres runs them only for the rows that survive LIMIT.
export const IP_ADDRESS_READ_SELECT = Prisma.sql`
  SELECT
    ip.id,
    ip.address::text AS address,
    ip.status,
    ip."dnsName",
    ip."organizationId",
    ip."vrfId",
    ip."interfaceId",
    ip."natInsideId",
    ip."createdAt",
    ip."updatedAt",
    ip."deletedAt",
    v.name AS "vrfName",
    v."deletedAt" AS "vrfDeletedAt",
    o.name AS "organizationName",
    i.name AS "interfaceName",
    d.id AS "deviceId",
    d.name AS "deviceName",
    d.role AS "deviceRole",
    z.id AS "zoneId",
    z.name AS "zoneName",
    r.id AS "rackId",
    r.name AS "rackName",
    nat.address::text AS "natInsideAddress",
    (SELECT json_build_object('id', c.id, 'prefix', c.prefix::text) ${SMALLEST_PREFIX_CONTAINING_IP}) AS "parentPrefix",
    COALESCE(
      (
        SELECT json_agg(json_build_object('id', o2.id, 'address', o2.address::text) ORDER BY o2.address)
        FROM "IpAddress" o2
        WHERE o2."natInsideId" = ip.id AND o2."deletedAt" IS NULL
      ),
      '[]'::json
    ) AS "natOutside"`;

/** `ip` with its VRF (v), owner (o), interface (i), the interface's device (d) with its zone (z) and rack (r), and NAT inside address (nat). */
export const IP_ADDRESS_READ_FROM = Prisma.sql`
  FROM "IpAddress" ip
  JOIN "Organization" o ON o.id = ip."organizationId"
  LEFT JOIN "Vrf" v ON v.id = ip."vrfId"
  LEFT JOIN "Interface" i ON i.id = ip."interfaceId"
  LEFT JOIN "Device" d ON d.id = i."deviceId"
  LEFT JOIN "Zone" z ON z.id = d."zoneId"
  LEFT JOIN "DeviceRackAssignment" dra ON dra."deviceId" = d.id AND dra."deletedAt" IS NULL
  LEFT JOIN "Rack" r ON r.id = dra."rackId" AND r."deletedAt" IS NULL
  LEFT JOIN "IpAddress" nat ON nat.id = ip."natInsideId"`;

const IP_ADDRESS_PARENT_PREFIX_JOIN = Prisma.sql`
  LEFT JOIN "Prefix" pp ON pp.id = (SELECT c.id ${SMALLEST_PREFIX_CONTAINING_IP})`;

/** The read FROM for a list page; the parent-prefix join runs for every row, so it is added only for its filter pill. */
export function ipAddressListFrom(filters: unknown): Prisma.Sql {
  return typeof filters === 'string' && filters.includes('prefix:')
    ? Prisma.sql`${IP_ADDRESS_READ_FROM} ${IP_ADDRESS_PARENT_PREFIX_JOIN}`
    : IP_ADDRESS_READ_FROM;
}

/** Name-pill relations of the read FROM, plus `parentPrefix` once its join is added. */
export const IP_ADDRESS_RELATION_ALIASES = { vrf: 'v', zone: 'z', device: 'd', organization: 'o', parentPrefix: 'pp' };

export interface IpAddressReadRow {
  id: string;
  address: string;
  status: IpStatus;
  dnsName: string | null;
  organizationId: string;
  vrfId: string | null;
  interfaceId: string | null;
  natInsideId: string | null;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
  vrfName: string | null;
  vrfDeletedAt: Date | null;
  organizationName: string;
  interfaceName: string | null;
  deviceId: string | null;
  deviceName: string | null;
  deviceRole: DeviceRole | null;
  zoneId: string | null;
  zoneName: string | null;
  rackId: string | null;
  rackName: string | null;
  natInsideAddress: string | null;
  parentPrefix: { id: string; prefix: string } | null;
  natOutside: Array<{ id: string; address: string }>;
}

export type IpAddressReadWithoutTags = Omit<IpAddressRead, 'tags'>;

export function toIpAddressRead({
  vrfName,
  vrfDeletedAt: _vrfDeletedAt,
  organizationName,
  interfaceName,
  deviceId,
  deviceName,
  deviceRole,
  zoneId,
  zoneName,
  rackId,
  rackName,
  natInsideAddress,
  ...row
}: IpAddressReadRow): IpAddressReadWithoutTags {
  return {
    ...row,
    vrf: row.vrfId ? { id: row.vrfId, name: vrfName ?? '' } : null,
    organization: { id: row.organizationId, name: organizationName },
    interface:
      row.interfaceId && deviceId
        ? {
            id: row.interfaceId,
            name: interfaceName ?? '',
            device: {
              id: deviceId,
              name: deviceName ?? '',
              role: deviceRole,
              zone: zoneId ? { id: zoneId, name: zoneName ?? '' } : null,
              rack: rackId ? { id: rackId, name: rackName ?? '' } : null,
            },
          }
        : null,
    natInside: row.natInsideId && natInsideAddress ? { id: row.natInsideId, address: natInsideAddress } : null,
  };
}

/** The NAT inside address is another live address of the same organization; null when valid. */
export async function natInsideError(
  client: Pick<PrismaClient, 'ipAddress'>,
  id: string | null,
  natInsideId: string,
  organizationId: string,
): Promise<string | null> {
  if (natInsideId === id) return 'An IP address cannot be its own NAT inside address';
  const inside = await client.ipAddress.findUnique({
    where: { id: natInsideId, organizationId, deletedAt: null },
    select: { id: true },
  });
  return inside ? null : 'NAT inside IP address not found';
}
