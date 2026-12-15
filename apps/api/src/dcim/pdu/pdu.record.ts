import { NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry, createActiveRecord } from '@repo/active-record';
import type { PdusQuery, UpdatePduRequest } from '@repo/api-client';
import { DeviceRole, DeviceStatus, PduPowerStatus, Prisma, TagObjectType } from '@repo/database';
import type { PaginatedResult } from '@repo/database/pagination';
import { paginateQuery } from '@repo/database/pagination';
import {
  deviceCoreInclude,
  DeviceCoreRowSchema,
  deviceListPaginationConfig,
  deviceListWhere,
  DeviceSpecColumnsSchema,
  softDeleteDeviceCables,
} from '@repo/device-domain';
import { taggedWhereClause } from '@repo/tags';
import { buildDeviceCorePatch, type DeviceUpdateResult, saveDeviceCoreUpdate } from 'src/common/device-core-patch.util';
import { z } from 'zod';

const pduAggregateInclude = {
  pdu: true,
  ...deviceCoreInclude,
} satisfies Prisma.DeviceInclude;

export const PduPersistenceSchema = DeviceSpecColumnsSchema.merge(DeviceCoreRowSchema).extend({
  pdu: z.object({
    id: z.string(),
    outletCount: z.number().int().nullable(),
    ratedAmperage: z.number().int().nullable(),
    voltageType: z.string().nullable(),
    powerStatus: z.nativeEnum(PduPowerStatus).nullable(),
    switchable: z.boolean().nullable(),
  }),
});

type _RawPduAggregate = Prisma.DeviceGetPayload<{ include: typeof pduAggregateInclude }>;
export type PduAggregate = Omit<_RawPduAggregate, 'pdu'> & { pdu: NonNullable<_RawPduAggregate['pdu']> };

export class PduRecord extends createActiveRecord(PduPersistenceSchema, 'device', {
  tenantField: 'supplierId',
  extension: { relationName: 'pdu' },
  discriminator: { role: DeviceRole.PDU },
  softDeleteField: 'deletedAt',
  include: pduAggregateInclude,
  actions: { read: 'device:read', create: 'device:create', update: 'device:update', delete: 'device:delete' },
}) {
  get data(): Readonly<PduAggregate> {
    return super.data as unknown as Readonly<PduAggregate>;
  }

  static async findByDeviceId(
    deviceId: string,
    opts?: { tx?: Prisma.TransactionClient; includeDeleted?: boolean },
  ): Promise<PduRecord | null> {
    this.requireAction('read');
    return this.findById(deviceId, opts);
  }

  static async findByDeviceIdOrThrow(
    deviceId: string,
    opts?: { tx?: Prisma.TransactionClient; includeDeleted?: boolean },
  ): Promise<PduRecord> {
    const record = await this.findByDeviceId(deviceId, opts);
    if (!record) throw new NotFoundException('PDU not found');
    return record;
  }

  static async listPaginated(query: PdusQuery): Promise<PaginatedResult<PduAggregate>> {
    this.requireAction('read');
    const where: Prisma.DeviceWhereInput = {
      ...deviceListWhere(query),
      ...(await taggedWhereClause(ActiveRecordRegistry.client, TagObjectType.DEVICE, query.tagId)),
      ...(query.decommissioned ? { deletedAt: { not: null } } : {}),
    };

    return paginateQuery<PduAggregate>(
      this._paginationDelegate<PduAggregate>({ includeDeleted: query.decommissioned ?? false }),
      query,
      deviceListPaginationConfig,
      { where },
    );
  }

  static async updateByDeviceId(deviceId: string, input: UpdatePduRequest): Promise<DeviceUpdateResult<PduRecord>> {
    this.requireAction('update');
    const record = await this.findByDeviceIdOrThrow(deviceId);
    return saveDeviceCoreUpdate(record, input, () => record.applyPatch(input));
  }

  static async decommissionByDeviceId(deviceId: string): Promise<void> {
    this.requireAction('delete');
    await ActiveRecordRegistry.transaction(async (tx) => {
      const record = await this.findByDeviceIdOrThrow(deviceId, { tx });
      record.set({ deletedAt: new Date(), status: DeviceStatus.MAINTENANCE });
      await record.save({ tx });
      await softDeleteDeviceCables(tx, [deviceId]);
    });
  }

  private applyPatch(input: UpdatePduRequest): void {
    const devicePatch = buildDeviceCorePatch(input);

    const pduPatch: {
      outletCount?: number | null;
      ratedAmperage?: number | null;
      voltageType?: string | null;
      powerStatus?: PduPowerStatus | null;
      switchable?: boolean | null;
    } = {};
    if (input.outletCount !== undefined) pduPatch.outletCount = input.outletCount;
    if (input.ratedAmperage !== undefined) pduPatch.ratedAmperage = input.ratedAmperage;
    if (input.voltageType !== undefined) pduPatch.voltageType = input.voltageType;
    if (input.powerStatus !== undefined) pduPatch.powerStatus = input.powerStatus;
    if (input.switchable !== undefined) pduPatch.switchable = input.switchable;

    this.set({ ...devicePatch, ...(Object.keys(pduPatch).length > 0 ? { pdu: pduPatch } : {}) });
  }
}
