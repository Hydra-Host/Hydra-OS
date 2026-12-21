import type { ZoneInventory } from '@repo/api-client';
import { circuitTerminationFilters, ownedCableIds, Prisma, type PrismaClient } from '@repo/database';
import { cableListConditions } from './cable-ends.query';
import { deviceCountsByRole } from './device-core.query';
import { unrackedDeviceCounts } from './rack-occupancy.query';

// What one zone holds, each count scoped like its list so it equals that list's total.
// `organizationId` is the hub tenant (owned rows, supplied devices); null is the admin scope.
export async function zoneInventory(
  prisma: PrismaClient,
  zoneId: string,
  organizationId: string | null,
): Promise<ZoneInventory> {
  const tenant = organizationId === null ? {} : { organizationId };
  const supplier = organizationId === null ? {} : { supplierId: organizationId };
  const live = { ...tenant, zoneId, deletedAt: null };
  const [
    devicesByRole,
    unrackedByRole,
    racks,
    cables,
    interfaces,
    prefixes,
    vlans,
    ipRanges,
    circuits,
    bgpSessions,
    clusters,
  ] = await Promise.all([
    deviceCountsByRole(prisma, { zoneId, ...supplier }),
    unrackedDeviceCounts(prisma, zoneId, supplier),
    prisma.rack.count({ where: live }),
    countCables(prisma, zoneId, organizationId),
    prisma.interface.count({ where: { deletedAt: null, device: { zoneId, ...supplier } } }),
    prisma.prefix.count({ where: live }),
    prisma.vlan.count({ where: live }),
    prisma.ipRange.count({ where: live }),
    prisma.circuit.count({ where: { ...tenant, AND: circuitTerminationFilters({ zoneId }) } }),
    prisma.bgpSession.count({ where: { ...tenant, device: { zoneId } } }),
    prisma.cluster.count({ where: { ...tenant, zoneId, dateDeleted: null } }),
  ]);
  return {
    devicesByRole,
    unrackedByRole,
    racks,
    cables,
    interfaces,
    prefixes,
    vlans,
    ipRanges,
    circuits,
    bgpSessions,
    clusters,
  };
}

async function countCables(prisma: PrismaClient, zoneId: string, organizationId: string | null): Promise<number> {
  const conditions = Prisma.join(cableListConditions('c', { zoneId }), ' AND ');
  const [row] = await prisma.$queryRaw<{ count: number }[]>`
    SELECT count(*)::int AS count FROM "Cable" c
    WHERE c."id" IN (${ownedCableIds(organizationId)}) AND ${conditions}`;
  return row?.count ?? 0;
}
