import type { Prisma, RackFace } from '@repo/database';

export interface RackPlacementWrite {
  deviceId: string;
  rackId: string;
  position: number | null;
  face: RackFace;
  heightU: number;
}

// `deviceId` is unique: the device's soft-deleted row is its last placement, revived in place (id kept).
// A row is created only when the device was never racked.
export async function createOrReviveRackAssignment(
  tx: Pick<Prisma.TransactionClient, 'deviceRackAssignment'>,
  { deviceId, ...placement }: RackPlacementWrite,
): Promise<string> {
  const [revived] = await tx.deviceRackAssignment.updateManyAndReturn({
    where: { deviceId, deletedAt: { not: null } },
    data: { ...placement, deletedAt: null },
    select: { id: true },
  });
  if (revived) return revived.id;
  const created = await tx.deviceRackAssignment.create({ data: { deviceId, ...placement }, select: { id: true } });
  return created.id;
}
