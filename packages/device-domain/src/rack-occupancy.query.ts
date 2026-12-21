import type { RackElevation, RackElevationUnit, UnrackedDeviceCount } from '@repo/api-client';
import { Prisma, RackFace, type PrismaClient } from '@repo/database';
import { deviceCountsByRole, liveRackAssignment, noLiveRackAssignment } from './device-core.query';

type AssignmentClient = Pick<PrismaClient, 'deviceRackAssignment'>;

export interface RackGeometry {
  id: string;
  heightU: number;
  startingUnit: number;
}

export interface RackOccupancy {
  deviceCount: number;
  usedU: number;
  utilizationPct: number;
}

export interface RackPlacement {
  position: number | null;
  heightU: number;
  face: RackFace;
}

const liveDevice = {
  ...liveRackAssignment,
  device: { deletedAt: null },
} satisfies Prisma.DeviceRackAssignmentWhereInput;

const EMPTY_OCCUPANCY: RackOccupancy = { deviceCount: 0, usedU: 0, utilizationPct: 0 };

export function rackUtilizationPct(usedU: number, heightU: number): number {
  return heightU > 0 ? Math.min(100, Math.round((usedU / heightU) * 100)) : 0;
}

export async function rackOccupancy(
  prisma: AssignmentClient,
  racks: Pick<RackGeometry, 'id' | 'heightU'>[],
): Promise<(rackId: string) => RackOccupancy> {
  if (racks.length === 0) return () => EMPTY_OCCUPANCY;
  const rackIds = racks.map((rack) => rack.id);
  const [counts, sums] = await Promise.all([
    prisma.deviceRackAssignment.groupBy({
      by: ['rackId'],
      where: { rackId: { in: rackIds }, ...liveDevice },
      _count: { _all: true },
    }),
    prisma.deviceRackAssignment.groupBy({
      by: ['rackId'],
      where: { rackId: { in: rackIds }, position: { not: null }, ...liveDevice },
      _sum: { heightU: true },
    }),
  ]);
  const countByRack = new Map(counts.map((row) => [row.rackId, row._count._all]));
  const usedByRack = new Map(sums.map((row) => [row.rackId, row._sum.heightU ?? 0]));
  const byRack = new Map(
    racks.map((rack) => {
      const usedU = usedByRack.get(rack.id) ?? 0;
      return [
        rack.id,
        { deviceCount: countByRack.get(rack.id) ?? 0, usedU, utilizationPct: rackUtilizationPct(usedU, rack.heightU) },
      ];
    }),
  );
  return (rackId) => byRack.get(rackId) ?? EMPTY_OCCUPANCY;
}

export async function rackElevation(
  prisma: AssignmentClient,
  rack: RackGeometry,
  face?: RackFace,
): Promise<RackElevation> {
  const assignments = await prisma.deviceRackAssignment.findMany({
    where: { rackId: rack.id, ...liveDevice, ...(face ? { OR: [{ face }, { position: null }] } : {}) },
    select: {
      position: true,
      face: true,
      heightU: true,
      device: { select: { id: true, name: true, role: true } },
    },
    orderBy: { device: { name: 'asc' } },
  });

  const occupant = new Map<string, (typeof assignments)[number]>();
  for (const a of assignments) {
    if (a.position === null) continue;
    const position = Number(a.position);
    for (let unit = Math.ceil(position); unit <= position + a.heightU - 1; unit++) {
      occupant.set(`${a.face}:${unit}`, a);
    }
  }

  const units: RackElevationUnit[] = [];
  for (const f of face ? [face] : [RackFace.FRONT, RackFace.REAR]) {
    for (let unit = rack.startingUnit; unit < rack.startingUnit + rack.heightU; unit++) {
      const hit = occupant.get(`${f}:${unit}`);
      units.push({
        unit,
        face: f,
        occupied: Boolean(hit),
        device: hit ? { ...hit.device, heightU: hit.heightU, position: Number(hit.position) } : null,
      });
    }
  }

  const zeroU = assignments.filter((a) => a.position === null).map((a) => ({ ...a.device, face: a.face }));
  return { units, zeroU };
}

export function rackPlacementError(
  rack: Pick<RackGeometry, 'heightU' | 'startingUnit'>,
  placement: RackPlacement,
  others: (RackPlacement & { deviceName: string })[],
): string | null {
  const { position, heightU, face } = placement;
  if (position === null) return null;
  if (heightU < 1) return 'A device with a position must be at least 1U tall';

  const lastUnit = rack.startingUnit + rack.heightU - 1;
  if (position < rack.startingUnit || position + heightU - 1 > lastUnit) {
    return `U${position} with height ${heightU}U does not fit units U${rack.startingUnit}-U${lastUnit}`;
  }

  const clash = others.find(
    (other) =>
      other.face === face &&
      other.position !== null &&
      position < other.position + other.heightU &&
      other.position < position + heightU,
  );
  return clash ? `U${position} on the ${face.toLowerCase()} face overlaps ${clash.deviceName}` : null;
}

/** Select for the device being racked: its zone, model height and any current rack. */
export const rackCandidateSelect = {
  zoneId: true,
  deviceModel: { select: { heightU: true } },
  rackAssignment: { where: liveRackAssignment, select: { rackId: true } },
} satisfies Prisma.DeviceSelect;

export function newRackPlacement(
  device: { deviceModel: { heightU: number | null } | null },
  input: { position?: number | null; face?: RackFace; heightU?: number },
): RackPlacement {
  const position = input.position ?? null;
  return {
    position,
    face: input.face ?? RackFace.FRONT,
    heightU: input.heightU ?? device.deviceModel?.heightU ?? (position === null ? 0 : 1),
  };
}

/** Audit-log fragment for where a device sits, e.g. `rack <id> at U12 FRONT`. */
export function describeRackPlacement(rackId: string, position: number | null, face: RackFace): string {
  return `rack ${rackId} at ${position === null ? '0U' : `U${position}`} ${face}`;
}

/** Why the placement does not fit the rack next to its other devices, or null when it fits. */
export async function rackPlacementConflict(
  prisma: AssignmentClient,
  rack: RackGeometry,
  placement: RackPlacement,
  excludeAssignmentId?: string,
): Promise<string | null> {
  if (placement.position === null) return null;
  const others = await prisma.deviceRackAssignment.findMany({
    where: {
      rackId: rack.id,
      position: { not: null },
      ...liveDevice,
      ...(excludeAssignmentId ? { id: { not: excludeAssignmentId } } : {}),
    },
    select: { position: true, face: true, heightU: true, device: { select: { name: true } } },
  });
  return rackPlacementError(
    rack,
    placement,
    others.map((other) => ({
      position: Number(other.position),
      face: other.face,
      heightU: other.heightU,
      deviceName: other.device.name,
    })),
  );
}

/** Locks a live rack row for the rest of the transaction (null when gone or soft deleted); bounds checks must use the geometry read here, not a pre-read. */
export async function lockRack(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  rackId: string,
): Promise<(RackGeometry & { zoneId: string }) | null> {
  const rows = await tx.$queryRaw<(RackGeometry & { zoneId: string })[]>`
    SELECT id, "heightU", "startingUnit", "zoneId" FROM "Rack" WHERE id = ${rackId} AND "deletedAt" IS NULL FOR UPDATE`;
  return rows[0] ?? null;
}

// Soft deletes a live rack of `scope` and its leftover assignments with one stamp. Null when there is no such rack;
// otherwise the live devices still racked, and nothing is written unless that is 0.
export async function softDeleteRack(
  tx: Pick<Prisma.TransactionClient, '$queryRaw' | 'rack' | 'deviceRackAssignment'>,
  rackId: string,
  scope: Prisma.RackWhereInput = {},
): Promise<number | null> {
  // Locking first makes a racking that commits meanwhile fail with 404, since lockRack reads live racks only.
  if (!(await lockRack(tx, rackId))) return null;
  const racked = await tx.deviceRackAssignment.count({ where: { rackId, ...liveDevice } });
  if (racked > 0) return racked;
  const deletedAt = new Date();
  const { count } = await tx.rack.updateMany({ where: { ...scope, id: rackId, deletedAt: null }, data: { deletedAt } });
  if (count === 0) return null;
  // Decommissioned devices keep their placement but no longer occupy the rack: it goes with the rack.
  await tx.deviceRackAssignment.updateMany({ where: { rackId, ...liveRackAssignment }, data: { deletedAt } });
  return 0;
}

/** Throws the caller's boundary error (`toError`) when the placement does not fit the rack. */
export async function assertRackPlacementFits(
  prisma: AssignmentClient,
  rack: RackGeometry,
  placement: RackPlacement,
  toError: (message: string) => Error,
  excludeAssignmentId?: string,
): Promise<void> {
  const conflict = await rackPlacementConflict(prisma, rack, placement, excludeAssignmentId);
  if (conflict) throw toError(conflict);
}

const unracked = (zoneId: string) =>
  ({ zoneId, deletedAt: null, ...noLiveRackAssignment }) satisfies Prisma.DeviceWhereInput;

export async function rackableDevices(
  prisma: Pick<PrismaClient, 'device'>,
  zoneId: string,
  search: string | undefined,
  scope: Prisma.DeviceWhereInput = {},
) {
  return prisma.device.findMany({
    where: {
      ...scope,
      ...unracked(zoneId),
      ...(search ? { name: { contains: search, mode: 'insensitive' } } : {}),
    },
    select: { id: true, name: true, role: true },
    orderBy: { name: 'asc' },
    take: 50,
  });
}

export async function unrackedDeviceCounts(
  prisma: Pick<PrismaClient, 'device'>,
  zoneId: string,
  scope: Prisma.DeviceWhereInput = {},
): Promise<UnrackedDeviceCount[]> {
  return deviceCountsByRole(prisma, { ...scope, ...unracked(zoneId) });
}
