import { IpStatus, Prisma } from '@repo/database';
import { isValidInetString } from './ensure-ip-address';

export type EnsureNatMappingOutcome = 'linked' | 'unchanged' | 'invalid' | 'inside-missing' | 'outside-in-use';

export interface EnsureNatMappingTx {
  $queryRaw<T = unknown>(query: Prisma.Sql): Promise<T>;
  ipAddress: {
    create(args: { data: Prisma.IpAddressUncheckedCreateInput }): Promise<unknown>;
    update(args: { where: { id: string }; data: Prisma.IpAddressUncheckedUpdateInput }): Promise<unknown>;
  };
}

/** Inside lookup is device-scoped (RFC1918 repeats across an org's devices); the outside row stays interface-unattached and only a standalone row is adopted: an attached public IP is never re-pointed, and one in the null VRF, where the insert would collide, is reported as in use. */
export async function ensureNatMapping(
  tx: EnsureNatMappingTx,
  params: {
    outsideAddress: string;
    insideAddress: string;
    organizationId: string;
    deviceId: string;
    dryRun?: boolean;
  },
): Promise<EnsureNatMappingOutcome> {
  const { outsideAddress, insideAddress, organizationId, deviceId, dryRun } = params;
  if (!isValidInetString(outsideAddress) || !isValidInetString(insideAddress)) return 'invalid';

  const insideRows = await tx.$queryRaw<Array<{ id: string }>>(
    Prisma.sql`
      SELECT ip.id FROM "IpAddress" ip
      JOIN "Interface" i ON i.id = ip."interfaceId"
      WHERE ip."organizationId" = ${organizationId}
        AND ip."deletedAt" IS NULL
        AND i."deviceId" = ${deviceId}
        AND host(ip.address) = host(${insideAddress}::inet)
      LIMIT 1
    `,
  );
  const insideId = insideRows[0]?.id;
  if (!insideId) return 'inside-missing';

  const outsideRows = await tx.$queryRaw<
    Array<{ id: string; natInsideId: string | null; attached: boolean; reserved: boolean }>
  >(
    Prisma.sql`
      SELECT id, "natInsideId",
             "interfaceId" IS NOT NULL AS attached,
             EXISTS (
               SELECT 1 FROM "Gateway" g
               JOIN "Prefix" p ON p.id = g."prefixId" AND p."deletedAt" IS NULL
               WHERE g."gatewayIpId" = "IpAddress".id
             ) AS reserved
      FROM "IpAddress"
      WHERE "organizationId" = ${organizationId}
        AND "deletedAt" IS NULL
        AND host(address) = host(${outsideAddress}::inet)
        AND ("interfaceId" IS NULL OR ("vrfId" IS NULL AND address = ${outsideAddress}::inet))
      ORDER BY "interfaceId" IS NULL DESC
      LIMIT 1
    `,
  );
  const existing = outsideRows[0];

  if (existing?.attached) return 'outside-in-use';

  if (!existing) {
    if (dryRun) return 'linked';
    await tx.ipAddress.create({
      data: { address: outsideAddress, status: IpStatus.ACTIVE, organizationId, natInsideId: insideId },
    });
    return 'linked';
  }

  if (existing.natInsideId === insideId) return 'unchanged';

  // A prefix gateway address is not ours to repoint.
  if (existing.reserved) return 'outside-in-use';

  if (dryRun) return 'linked';
  await tx.ipAddress.update({ where: { id: existing.id }, data: { natInsideId: insideId } });
  return 'linked';
}

/** Unlinks the standalone outside rows that NAT into the device and are not in the keep list; returns the count. */
export function clearStaleNatMappings(
  tx: { $executeRaw(query: Prisma.Sql): Promise<number> },
  deviceId: string,
  keepOutsideAddresses: string[],
): Promise<number> {
  return tx.$executeRaw(Prisma.sql`
    UPDATE "IpAddress" o
    SET "natInsideId" = NULL, "updatedAt" = now()
    WHERE o."interfaceId" IS NULL
    AND o."deletedAt" IS NULL
    AND o."natInsideId" IN (
      SELECT ip.id
      FROM "IpAddress" ip
      JOIN "Interface" i ON i.id = ip."interfaceId"
      WHERE i."deviceId" = ${deviceId}
    )
    AND host(o.address) <> ALL(
      SELECT host(a::inet)
      FROM unnest(${keepOutsideAddresses.filter(isValidInetString)}::text[]) AS a
    )
  `);
}
