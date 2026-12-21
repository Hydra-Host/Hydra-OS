import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry, conflictOnUniqueViolation, createActiveRecord } from '@repo/active-record';
import type { DcimRackAssignmentListQuery } from '@repo/api-client';
import { Prisma, RackFace } from '@repo/database';
import type { PaginatedResult } from '@repo/database/pagination';
import { paginateQuery } from '@repo/database/pagination';
import {
  assertRackPlacementFits,
  createOrReviveRackAssignment,
  liveRackAssignment,
  lockRack,
  newRackPlacement,
  rackAssignmentPaginationConfig,
  rackCandidateSelect,
  type RackGeometry,
  type RackPlacement,
} from '@repo/device-domain';
import { DeviceRoleSummaryRowSchema, nameSummarySelect, RackSummaryRowSchema } from 'src/common/summary-select';
import { z } from 'zod';
import { RackRecord } from '../rack/rack.record';

const POSITION_TAKEN = 'Another device already starts at that position on this face';

export const RackAssignmentPersistenceSchema = z.object({
  id: z.string(),
  deviceId: z.string(),
  rackId: z.string(),
  position: z.coerce.number().nullable(),
  face: z.nativeEnum(RackFace),
  heightU: z.number(),
  deletedAt: z.date().nullable(),
  device: DeviceRoleSummaryRowSchema.extend({
    deviceModel: z.object({ id: z.string(), model: z.string() }).nullable(),
  }),
  rack: RackSummaryRowSchema.extend({ heightU: z.number(), startingUnit: z.number() }),
});

const assignmentInclude = {
  device: { select: { id: true, name: true, role: true, deviceModel: { select: { id: true, model: true } } } },
  rack: { select: { ...nameSummarySelect, heightU: true, startingUnit: true, zone: { select: nameSummarySelect } } },
} as const;

export interface AssignDeviceInput {
  rackId: string;
  deviceId: string;
  position?: number | null;
  face?: RackFace;
  heightU?: number;
}

export interface UpdateAssignmentInput {
  position?: number | null;
  face?: RackFace;
  heightU?: number;
}

export class RackAssignmentRecord extends createActiveRecord(RackAssignmentPersistenceSchema, 'deviceRackAssignment', {
  tenantField: 'rack.organizationId',
  softDeleteField: 'deletedAt',
  include: assignmentInclude,
  actions: { read: 'dcim:read', create: 'dcim:update', update: 'dcim:update', delete: 'dcim:update' },
}) {
  static async listPaginated(query: DcimRackAssignmentListQuery): Promise<PaginatedResult<RackAssignmentRecord>> {
    this.requireAction('read');
    await RackRecord.findByIdOrThrow(query.rackId);
    const result = await paginateQuery<z.infer<typeof RackAssignmentPersistenceSchema>>(
      this._delegate(),
      query,
      rackAssignmentPaginationConfig,
      { where: { rackId: query.rackId, device: { deletedAt: null } }, include: assignmentInclude },
    );
    return { ...result, data: result.data.map((row) => this.fromRow(row)) };
  }

  static async findByIdOrThrow(id: string): Promise<RackAssignmentRecord> {
    this.requireAction('read');
    const record = await this.findOne({ where: { id } });
    if (!record) {
      throw new NotFoundException('Rack assignment not found');
    }
    return record;
  }

  static async assign(input: AssignDeviceInput): Promise<RackAssignmentRecord> {
    this.requireAction('create');
    const organizationId = ActiveRecordRegistry.context?.organizationId;
    if (!organizationId) {
      throw new BadRequestException('No active organization in request context');
    }
    const [rack, device] = await Promise.all([
      RackRecord.findByIdOrThrow(input.rackId),
      ActiveRecordRegistry.client.device.findUnique({
        where: { id: input.deviceId, supplierId: organizationId, deletedAt: null },
        select: rackCandidateSelect,
      }),
    ]);
    if (!device) {
      throw new NotFoundException('Device not found');
    }
    if (device.zoneId !== rack.data.zoneId) {
      throw new BadRequestException('Device and rack are in different zones');
    }
    if (device.rackAssignment) {
      throw new ConflictException('Device is already racked; move or unrack it first');
    }

    const placement = newRackPlacement(device, input);
    const created = await conflictOnUniqueViolation(
      () =>
        ActiveRecordRegistry.client.$transaction(async (tx) => {
          await assertRackPlacementFits(tx, await lockedRack(tx, rack.data.id), placement, badRequest);
          const id = await createOrReviveRackAssignment(tx, {
            rackId: input.rackId,
            deviceId: input.deviceId,
            ...placement,
          });
          return tx.deviceRackAssignment.findUniqueOrThrow({ where: { id }, include: assignmentInclude });
        }),
      POSITION_TAKEN,
    );
    return new this(created, 'persisted');
  }

  static async updateById(id: string, input: UpdateAssignmentInput): Promise<RackAssignmentRecord> {
    this.requireAction('update');
    const { data } = await this.findByIdOrThrow(id);
    const placement: RackPlacement = {
      position: input.position !== undefined ? input.position : data.position,
      face: input.face ?? data.face,
      heightU: input.heightU ?? data.heightU,
    };
    const updated = await conflictOnUniqueViolation(
      () =>
        ActiveRecordRegistry.client.$transaction(async (tx) => {
          await assertRackPlacementFits(tx, await lockedRack(tx, data.rackId), placement, badRequest, id);
          return this._unscopedDelegate(tx).update({
            where: { id, ...liveRackAssignment },
            data: placement,
            include: assignmentInclude,
          });
        }),
      POSITION_TAKEN,
    );
    return new this(updated, 'persisted');
  }

  static async deleteById(id: string): Promise<void> {
    this.requireAction('delete');
    const existing = await this.findByIdOrThrow(id);
    await existing.delete();
  }
}

const badRequest = (message: string) => new BadRequestException(message);

async function lockedRack(tx: Prisma.TransactionClient, rackId: string): Promise<RackGeometry> {
  const rack = await lockRack(tx, rackId);
  if (!rack) {
    throw new NotFoundException('Rack not found');
  }
  return rack;
}
