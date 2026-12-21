import { IpStatus, Prisma } from '@repo/database';
import { isIP } from 'node:net';

export type EnsureIpAddressOutcome = 'created' | 'attached' | 'unchanged' | 'invalid' | 'assigned-elsewhere';

export interface EnsureIpAddressTx {
  $queryRaw<T = unknown>(query: Prisma.Sql): Promise<T>;
  ipAddress: {
    create(args: { data: Prisma.IpAddressUncheckedCreateInput }): Promise<unknown>;
    update(args: { where: { id: string }; data: Prisma.IpAddressUncheckedUpdateInput }): Promise<unknown>;
  };
}

export function isValidInetString(address: string): boolean {
  const [host, mask, ...rest] = address.split('/');
  if (rest.length > 0 || !host) return false;
  const family = isIP(host);
  if (family === 0) return false;
  if (mask === undefined) return true;
  if (!/^\d{1,3}$/.test(mask)) return false;
  return parseInt(mask, 10) <= (family === 4 ? 32 : 128);
}

/** Lookup is by host part within the VRF of the zone's most specific prefix (zoneId null only for zoneless devices);
 *  new rows record that VRF, and an IP attached to another device's interface is never stolen. */
export async function ensureIpAddress(
  tx: EnsureIpAddressTx,
  params: {
    address: string;
    interfaceId: string;
    deviceId: string;
    organizationId: string;
    zoneId: string | null;
    dryRun?: boolean;
  },
): Promise<EnsureIpAddressOutcome> {
  const { address, interfaceId, deviceId, organizationId, zoneId, dryRun } = params;
  if (!isValidInetString(address)) return 'invalid';

  // One statement so the scope VRF and the matched row come from one snapshot; a legacy no-VRF row counts as its device's zone's.
  const rows = await tx.$queryRaw<
    Array<{ scopeVrfId: string | null; id: string | null; interfaceId: string | null; deviceId: string | null }>
  >(
    Prisma.sql`
      WITH scope AS (
        SELECT p."vrfId" FROM "Prefix" p
        WHERE p."zoneId" = ${zoneId} AND p."organizationId" = ${organizationId}
          AND p."deletedAt" IS NULL AND host(${address}::inet)::inet <<= p.prefix
        ORDER BY masklen(p.prefix) DESC, (p."vrfId" IS NULL) DESC
        LIMIT 1
      )
      SELECT s."vrfId" AS "scopeVrfId", m.id, m."interfaceId", m."deviceId"
      FROM (SELECT (SELECT "vrfId" FROM scope) AS "vrfId") s
      LEFT JOIN LATERAL (
        SELECT ip.id, ip."interfaceId", i."deviceId"
        FROM "IpAddress" ip
        LEFT JOIN "Interface" i ON i.id = ip."interfaceId"
        LEFT JOIN "Device" d ON d.id = i."deviceId"
        WHERE ip."organizationId" = ${organizationId}
          AND ip."deletedAt" IS NULL
          AND host(ip.address) = host(${address}::inet)
          AND (ip."vrfId" IS NOT DISTINCT FROM s."vrfId"
               OR (ip."vrfId" IS NULL AND d."zoneId" = ${zoneId})
               OR i."deviceId" = ${deviceId}
               OR (ip."interfaceId" IS NULL AND ip."vrfId" IS NULL))
        ORDER BY COALESCE(i."deviceId" = ${deviceId}, false) DESC,
                 (ip."vrfId" IS NOT DISTINCT FROM s."vrfId") DESC,
                 (ip."interfaceId" IS NOT NULL) DESC
        LIMIT 1
      ) m ON true
    `,
  );
  const row = rows[0];
  const vrfId = row?.scopeVrfId ?? null;
  const existing = row?.id ? { id: row.id, interfaceId: row.interfaceId, deviceId: row.deviceId } : undefined;

  if (!existing) {
    if (dryRun) return 'created';
    await tx.ipAddress.create({
      data: {
        address,
        status: IpStatus.ACTIVE,
        organizationId,
        vrfId,
        interfaceId,
      },
    });
    return 'created';
  }

  if (existing.interfaceId === interfaceId) return 'unchanged';
  if (existing.interfaceId !== null && existing.deviceId !== deviceId) return 'assigned-elsewhere';

  if (dryRun) return 'attached';
  await tx.ipAddress.update({
    where: { id: existing.id },
    data: { interfaceId },
  });
  return 'attached';
}
