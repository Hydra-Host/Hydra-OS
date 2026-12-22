import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry, conflictOnUniqueViolation, createActiveRecord } from '@repo/active-record';
import type {
  CreateDeviceModelRequest,
  DeviceModelListQuery,
  DeviceRoleCount,
  UpdateDeviceModelRequest,
} from '@repo/api-client';
import { Airflow, Prisma } from '@repo/database';
import type { PaginatedResult } from '@repo/database/pagination';
import { paginateQuery } from '@repo/database/pagination';
import { deviceCountsByRole, deviceModelSlug } from '@repo/device-domain';
import { ManufacturerRecord } from '@repo/global-catalogs';
import { NameSummaryRowSchema, nameSummarySelect } from 'src/common/summary-select';
import { z } from 'zod';
import { deviceModelPaginationConfig } from './device-model.pagination';

const DUPLICATE_MESSAGE = 'A device model with this manufacturer and model already exists';

const DeviceModelPersistenceSchema = z.object({
  id: z.string(),
  manufacturerId: z.string(),
  manufacturer: NameSummaryRowSchema,
  model: z.string(),
  slug: z.string().nullable(),
  formFactor: z.string().nullable(),
  description: z.string().nullable(),
  isFullDepth: z.boolean(),
  heightU: z.number().nullable(),
  maxPowerW: z.number().nullable(),
  airflow: z.nativeEnum(Airflow).nullable(),
  _count: z.object({ devices: z.number() }),
  createdAt: z.date(),
  updatedAt: z.date(),
});
type DeviceModelRow = z.infer<typeof DeviceModelPersistenceSchema>;

// Supplied devices count as the caller's, matching how the per-role device lists scope them.
function callerDevices() {
  return { deletedAt: null, supplierId: ActiveRecordRegistry.context?.organizationId };
}

function deviceModelInclude() {
  return {
    manufacturer: { select: nameSummarySelect },
    _count: { select: { devices: { where: callerDevices() } } },
  };
}

// The slug is the zone controller's device_type key, so it follows manufacturer + model like the admin catalog.
function deriveSlug(manufacturer: string, model: string): string {
  const slug = deviceModelSlug(manufacturer, model);
  if (!slug) throw new BadRequestException(`Manufacturer "${manufacturer}" and model "${model}" produce an empty slug`);
  return slug;
}

export class DeviceModelRecord extends createActiveRecord(DeviceModelPersistenceSchema, 'deviceModel') {
  static async listPaginated(query: DeviceModelListQuery): Promise<PaginatedResult<DeviceModelRecord>> {
    const result = await paginateQuery<DeviceModelRow>(this._delegate(), query, deviceModelPaginationConfig, {
      include: deviceModelInclude(),
    });
    return { ...result, data: result.data.map((row) => this.fromRow(row)) };
  }

  static async findByIdOrThrow(id: string): Promise<DeviceModelRecord> {
    const record = await this.findOne({ where: { id }, include: deviceModelInclude() });
    if (!record) throw new NotFoundException('Device model not found');
    return record;
  }

  static devicesByRole(id: string): Promise<DeviceRoleCount[]> {
    return deviceCountsByRole(ActiveRecordRegistry.client, { ...callerDevices(), deviceModelId: id });
  }

  static async createOne(input: CreateDeviceModelRequest): Promise<DeviceModelRecord> {
    const manufacturer = await ManufacturerRecord.findByIdOrThrow(input.manufacturerId);
    const created = await conflictOnUniqueViolation(
      () =>
        this._delegate().create({
          data: {
            manufacturerId: input.manufacturerId,
            model: input.model,
            slug: deriveSlug(manufacturer.data.name, input.model),
            formFactor: input.formFactor ?? undefined,
            description: input.description ?? undefined,
            isFullDepth: input.isFullDepth ?? undefined,
            heightU: input.heightU ?? undefined,
            maxPowerW: input.maxPowerW ?? undefined,
            airflow: input.airflow ?? undefined,
          },
          include: deviceModelInclude(),
        }),
      DUPLICATE_MESSAGE,
    );
    return this.fromRow(created);
  }

  static async updateById(id: string, input: UpdateDeviceModelRequest): Promise<DeviceModelRecord> {
    const existing = await this.findByIdOrThrow(id);
    const identityChanged = input.manufacturerId !== undefined || input.model !== undefined;
    const model = input.model ?? existing.data.model;

    let slug: string | undefined;
    if (identityChanged) {
      const manufacturer =
        input.manufacturerId === undefined
          ? existing.data.manufacturer
          : (await ManufacturerRecord.findByIdOrThrow(input.manufacturerId)).data;
      slug = deriveSlug(manufacturer.name, model);
    }

    const updated = await conflictOnUniqueViolation(
      () =>
        this._delegate().update({
          where: { id },
          data: {
            manufacturerId: input.manufacturerId,
            model: input.model,
            slug,
            formFactor: input.formFactor,
            description: input.description,
            isFullDepth: input.isFullDepth,
            heightU: input.heightU,
            maxPowerW: input.maxPowerW,
            airflow: input.airflow,
          },
          include: deviceModelInclude(),
        }),
      DUPLICATE_MESSAGE,
    );
    return this.fromRow(updated);
  }

  static async deleteById(id: string): Promise<void> {
    const existing = await this.findByIdOrThrow(id);
    await existing.ensureUnused();
    try {
      // Tombstoned devices keep their model until it is deleted; the FK restricts only live assignments.
      await ActiveRecordRegistry.transaction(async (tx) => {
        await tx.device.updateMany({
          where: { deviceModelId: id, deletedAt: { not: null } },
          data: { deviceModelId: null },
        });
        await tx.deviceModel.delete({ where: { id } });
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003') {
        await existing.ensureUnused();
        throw new ConflictException(`${existing.label} was assigned to a device while it was being deleted; try again`);
      }
      throw error;
    }
  }

  get label(): string {
    return `${this.data.manufacturer.name} ${this.data.model}`;
  }

  // Device models are global, so every org's live devices count, not just the caller's.
  async ensureUnused(): Promise<void> {
    const devices = await ActiveRecordRegistry.client.device.count({
      where: { deviceModelId: this.data.id, deletedAt: null },
    });
    if (devices > 0) {
      throw new ConflictException(
        `${this.label} is used by ${devices} device(s); move them to another model before deleting it`,
      );
    }
  }
}
