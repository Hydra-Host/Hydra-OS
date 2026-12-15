import type { Prisma, PrismaClient } from '@repo/database';

export type ZoneMonitoringPrisma = Pick<PrismaClient, 'zoneMonitoring' | '$transaction'>;

// the one write path for zone telemetry settings, shared by every writer; a cleared setting has no row
export async function writeZoneMonitoringRows(
  prisma: ZoneMonitoringPrisma,
  zoneId: string,
  changes: { upserts: ReadonlyArray<{ key: string; value: Prisma.InputJsonValue }>; deletes: string[] },
): Promise<void> {
  await prisma.$transaction([
    ...changes.upserts.map(({ key, value }) =>
      prisma.zoneMonitoring.upsert({
        where: { zoneId_key: { zoneId, key } },
        create: { zoneId, key, value },
        update: { value },
      }),
    ),
    prisma.zoneMonitoring.deleteMany({ where: { zoneId, key: { in: changes.deletes } } }),
  ]);
}
