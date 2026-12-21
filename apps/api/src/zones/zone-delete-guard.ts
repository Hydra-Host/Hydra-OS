import { ConflictException, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@repo/database';
import { zoneAclLockKey } from '@repo/utils';

export async function assertZoneHasNoLiveDevices(tx: Prisma.TransactionClient, zoneId: string): Promise<void> {
  // Advisory lock before the row lock: credential rotation takes them in this order, so the reverse could deadlock.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${zoneAclLockKey(zoneId)}))`;
  // FOR UPDATE, not NO KEY UPDATE: only it conflicts with the FK KEY SHARE a device insert or move into the zone takes.
  const live = await tx.$queryRaw<
    Array<{ id: string }>
  >`SELECT id FROM "Zone" WHERE id = ${zoneId} AND "deletedAt" IS NULL FOR UPDATE`;
  if (live.length === 0) {
    throw new NotFoundException('Zone not found');
  }
  const deviceCount = await tx.device.count({ where: { zoneId, deletedAt: null } });
  if (deviceCount > 0) {
    throw new ConflictException(
      `Cannot delete zone: ${deviceCount} device(s) still belong to it. Delete them or move them to another zone first.`,
    );
  }
}
