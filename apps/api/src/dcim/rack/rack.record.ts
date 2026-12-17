import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry, conflictOnUniqueViolation, createActiveRecord } from '@repo/active-record';
import type {
  DcimRackListQuery,
  DeviceRoleSummary,
  RackElevation,
  RackSummary,
  UnrackedDeviceCount,
} from '@repo/api-client';
import { RackFace, RackStatus, TagObjectType, type Prisma, type PrismaClient } from '@repo/database';
import type { PaginatedResult } from '@repo/database/pagination';
import { paginateQuery } from '@repo/database/pagination';
import { lockRack, rackableDevices, rackElevation, unrackedDeviceCounts, type RackGeometry } from '@repo/device-domain';
import { deleteObjectTagAssignments, taggedWhereClause } from '@repo/tags';
import { NameSummaryRowSchema, nameSummarySelect, rackSummary } from 'src/common/summary-select';
import { z } from 'zod';
import { rackPaginationConfig } from './rack.pagination';

const MAX_RACK_UNITS = 1000;
// The name pre-check can still lose a race, so the write maps both zone unique indexes to one 409.
const RACK_TAKEN = 'Rack name and facility ID must be unique per zone';

export const RackPersistenceSchema = z.object({
  id: z.string(),
  name: z.string(),
  facilityId: z.string().nullable(),
  status: z.string(),
  roleId: z.string().nullable(),
  role: NameSummaryRowSchema.nullable(),
  heightU: z.number(),
  startingUnit: z.number(),
  description: z.string().nullable(),
  serial: z.string().nullable(),
  assetTag: z.string().nullable(),
  zoneId: z.string(),
  zone: NameSummaryRowSchema.extend({ region: NameSummaryRowSchema.nullable() }),
  organizationId: z.string().nullable(),
  organization: NameSummaryRowSchema.nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

const RackRoleGroupCountRowSchema = z.object({
  roleId: z.string().nullable(),
  _count: z.object({ _all: z.number() }),
});

const rackInclude = {
  zone: { select: { ...nameSummarySelect, region: { select: nameSummarySelect } } },
  role: { select: nameSummarySelect },
  organization: { select: nameSummarySelect },
} as const;

export interface CreateRackInput {
  name: string;
  facilityId?: string | null;
  status?: RackStatus;
  roleId?: string | null;
  heightU?: number;
  startingUnit?: number;
  description?: string | null;
  serial?: string | null;
  assetTag?: string | null;
  zoneId: string;
}

export interface UpdateRackInput {
  name?: string;
  facilityId?: string | null;
  status?: RackStatus;
  roleId?: string | null;
  heightU?: number;
  startingUnit?: number;
  description?: string | null;
  serial?: string | null;
  assetTag?: string | null;
}

export class RackRecord extends createActiveRecord(RackPersistenceSchema, 'rack', {
  tenantField: 'organizationId',
  actions: { read: 'dcim:read', create: 'dcim:create', update: 'dcim:update', delete: 'dcim:delete' },
}) {
  static async listByZone(zoneId: string): Promise<RackRecord[]> {
    this.requireAction('read');
    return this.findMany({
      where: { zoneId },
      orderBy: { name: 'asc' },
      include: rackInclude,
    });
  }

  // Tenant-visible racks per rack role; the org pin comes from `_delegate()`.
  static async countByRoleIds(roleIds: string[]): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    if (roleIds.length === 0) return counts;
    const rows = await this._delegate().groupBy({
      by: ['roleId'],
      where: { roleId: { in: roleIds } },
      _count: { _all: true },
    });
    for (const row of RackRoleGroupCountRowSchema.array().parse(rows)) {
      if (row.roleId) counts.set(row.roleId, row._count._all);
    }
    return counts;
  }

  static async listPaginated(query: DcimRackListQuery): Promise<PaginatedResult<RackRecord>> {
    this.requireAction('read');
    const result = await paginateQuery<z.infer<typeof RackPersistenceSchema>>(
      this._delegate(),
      query,
      rackPaginationConfig,
      {
        where: await taggedWhereClause(ActiveRecordRegistry.client, TagObjectType.RACK, query.tagId),
        include: rackInclude,
      },
    );
    return {
      ...result,
      data: result.data.map((row) => this.fromRow(row)),
    };
  }

  static async findByIdOrThrow(id: string): Promise<RackRecord> {
    this.requireAction('read');
    const record = await this.findOne({ where: { id }, include: rackInclude });
    if (!record) {
      throw new NotFoundException('Rack not found');
    }
    return record;
  }

  static async create(input: CreateRackInput): Promise<RackRecord> {
    this.requireAction('create');
    const ctx = ActiveRecordRegistry.context;
    if (!ctx) {
      throw new BadRequestException('No active organization in request context');
    }
    await assertParentZoneReachable(input.zoneId, ctx.organizationId);
    await this.ensureNameUnique(input.zoneId, input.name);
    const heightU = input.heightU ?? 42;
    const startingUnit = input.startingUnit ?? 1;
    this.validateHeightU(heightU);
    this.validateStartingUnit(startingUnit);

    const delegate = this._unscopedDelegate();
    const created = await conflictOnUniqueViolation(
      () =>
        delegate.create({
          data: {
            name: input.name,
            facilityId: input.facilityId ?? undefined,
            status: input.status ?? RackStatus.ACTIVE,
            roleId: input.roleId ?? undefined,
            heightU,
            startingUnit,
            description: input.description ?? undefined,
            serial: input.serial ?? undefined,
            assetTag: input.assetTag ?? undefined,
            zoneId: input.zoneId,
            organizationId: ctx.organizationId,
          },
          include: rackInclude,
        }),
      RACK_TAKEN,
    );

    return new this(created, 'persisted');
  }

  static async updateById(id: string, input: UpdateRackInput): Promise<RackRecord> {
    this.requireAction('update');
    const existing = await this.findByIdOrThrow(id);

    if (input.name !== undefined) {
      await this.ensureNameUnique(existing.data.zoneId, input.name, id);
    }

    const effectiveHeightU = input.heightU !== undefined ? input.heightU : existing.data.heightU;
    const effectiveStartingUnit = input.startingUnit !== undefined ? input.startingUnit : existing.data.startingUnit;
    this.validateHeightU(effectiveHeightU);
    this.validateStartingUnit(effectiveStartingUnit);

    const shrinks = input.heightU !== undefined && input.heightU < existing.data.heightU;

    const { organizationId: _ignoreOrgId, ...safeUpdates } = input as UpdateRackInput & {
      organizationId?: unknown;
    };

    // Pin WHERE to the record's known org: TOCTOU defense against concurrent admin reassignment.
    const update = (tx?: Prisma.TransactionClient) =>
      this._unscopedDelegate(tx).update({
        where: { id, organizationId: existing.data.organizationId },
        data: safeUpdates,
        include: rackInclude,
      });
    const updated = await conflictOnUniqueViolation(
      () =>
        shrinks
          ? ActiveRecordRegistry.client.$transaction(async (tx) => {
              const locked = await lockRack(tx, id);
              if (!locked) {
                throw new NotFoundException('Rack not found');
              }
              await this.ensureHeightSufficient(
                id,
                input.heightU ?? locked.heightU,
                input.startingUnit ?? locked.startingUnit,
                tx,
              );
              return update(tx);
            })
          : update(),
      RACK_TAKEN,
    );
    return new this(updated, 'persisted');
  }

  static async deleteById(id: string): Promise<void> {
    this.requireAction('delete');
    const existing = await this.findByIdOrThrow(id);
    await ActiveRecordRegistry.client.$transaction(async (tx) => {
      const racked = await tx.deviceRackAssignment.count({ where: { rackId: id, device: { deletedAt: null } } });
      if (racked > 0) {
        throw new ConflictException(
          `Rack still holds ${racked} ${racked === 1 ? 'device' : 'devices'}; unrack them before deleting it`,
        );
      }
      // Decommissioned devices keep their placement but no longer occupy the rack.
      await tx.deviceRackAssignment.deleteMany({ where: { rackId: id } });
      await deleteObjectTagAssignments(tx, TagObjectType.RACK, id);
      // The record scope pins WHERE to its org: same TOCTOU defense-in-depth as updateById.
      await existing.delete({ tx });
    });
  }

  static async getElevation(rackId: string, face?: RackFace): Promise<RackElevation> {
    const rack = await this.findByIdOrThrow(rackId);
    return rackElevation(ActiveRecordRegistry.client, rack.geometry, face);
  }

  get geometry(): RackGeometry {
    return { id: this.data.id, heightU: this.data.heightU, startingUnit: this.data.startingUnit };
  }

  /** Supplied devices count as the caller's, matching how the device lists scope them. */
  static async unrackedInZone(zoneId: string): Promise<UnrackedDeviceCount[]> {
    this.requireAction('read');
    const organizationId = ActiveRecordRegistry.context?.organizationId;
    return unrackedDeviceCounts(ActiveRecordRegistry.client, zoneId, { supplierId: organizationId });
  }

  static async rackableDevices(rackId: string, search?: string): Promise<DeviceRoleSummary[]> {
    const rack = await this.findByIdOrThrow(rackId);
    const organizationId = ActiveRecordRegistry.context?.organizationId;
    return rackableDevices(ActiveRecordRegistry.client, rack.data.zoneId, search, { supplierId: organizationId });
  }

  /** Neighbouring racks in the zone; the `natural` collation on `name` makes `lt`/`gt` walk 9 before 10. */
  async siblings(): Promise<{ prev: RackSummary | null; next: RackSummary | null }> {
    const { zoneId, name, zone } = this.data;
    const neighbour = async (where: object, direction: 'asc' | 'desc') => {
      const row = NameSummaryRowSchema.nullable().parse(
        await RackRecord._delegate().findFirst({
          where: { zoneId, ...where },
          orderBy: { name: direction },
          select: nameSummarySelect,
        }),
      );
      return row && rackSummary({ ...row, zone });
    };
    const [prev, next] = await Promise.all([
      neighbour({ name: { lt: name } }, 'desc'),
      neighbour({ name: { gt: name } }, 'asc'),
    ]);
    return { prev, next };
  }

  static validateHeightU(heightU: number) {
    if (heightU < 1) {
      throw new BadRequestException('Rack height must be at least 1U');
    }
    if (heightU > MAX_RACK_UNITS) {
      throw new BadRequestException(`Rack height must be at most ${MAX_RACK_UNITS}U`);
    }
  }

  static validateStartingUnit(startingUnit: number) {
    if (startingUnit < 1) {
      throw new BadRequestException('Starting unit must be at least 1');
    }
    if (startingUnit > MAX_RACK_UNITS) {
      throw new BadRequestException(`Starting unit must be at most ${MAX_RACK_UNITS}`);
    }
  }

  static async ensureNameUnique(zoneId: string, name: string, excludeId?: string) {
    const delegate = this._unscopedDelegate();
    const existing = await delegate.findFirst({
      where: { zoneId, name, ...(excludeId ? { id: { not: excludeId } } : {}) },
    });
    if (existing) {
      throw new ConflictException('Rack name must be unique per zone');
    }
  }

  static async ensureHeightSufficient(
    rackId: string,
    newHeightU: number,
    startingUnit: number,
    client: Pick<PrismaClient, 'deviceRackAssignment'> = ActiveRecordRegistry.client,
  ) {
    const maxUnit = startingUnit + newHeightU - 1;
    const assignments = await client.deviceRackAssignment.findMany({
      where: { rackId, device: { deletedAt: null } },
      select: { position: true, heightU: true },
    });

    for (const assignment of assignments) {
      if (assignment.position === null) continue;
      const topUnit = Number(assignment.position) + assignment.heightU - 1;
      if (topUnit > maxUnit) {
        throw new BadRequestException(
          `Cannot reduce rack height: device at position ${String(assignment.position)} extends to U${topUnit}, but new max is U${maxUnit}`,
        );
      }
    }
  }
}

export async function assertParentZoneReachable(zoneId: string, callerOrgId: string): Promise<void> {
  const zone = await ActiveRecordRegistry.client.zone.findUnique({
    where: { id: zoneId, organizationId: callerOrgId },
    select: { id: true },
  });
  if (!zone) {
    throw new NotFoundException('Zone not found');
  }
}
