import { ConflictException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry, conflictOnUniqueViolation, createActiveRecord } from '@repo/active-record';
import type { Prisma } from '@repo/database';
import {
  paginateQuery,
  type PaginatedResult,
  type PaginationConfig,
  type PaginationQuery,
} from '@repo/database/pagination';
import { z } from 'zod';

import { lockFacilityChildWrites } from '../advisory-locks';
import { LiveContactRecord } from '../contacts/live-contact.record';
import { facilityOperatorPaginationConfig, facilityPaginationConfig } from './facility.pagination';

const DUPLICATE_MESSAGE = 'A facility with this name already exists';

const FacilityPersistenceSchema = z.object({
  id: z.string(),
  name: z.string(),
  internalName: z.string().nullable(),
  operator: z.string().nullable(),
  website: z.string().nullable(),
  notes: z.string().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
  deletedAt: z.date().nullable(),
});
export type FacilityRow = z.infer<typeof FacilityPersistenceSchema>;

export interface CreateFacilityInput {
  name: string;
  internalName?: string | null;
  operator?: string | null;
  website?: string | null;
  notes?: string | null;
}

export type UpdateFacilityInput = Partial<CreateFacilityInput>;

// Only keys present in the input: `record.set()` would otherwise null omitted fields on a partial update.
function pickFacilityFields(input: UpdateFacilityInput) {
  return {
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.internalName !== undefined ? { internalName: input.internalName } : {}),
    ...(input.operator !== undefined ? { operator: input.operator } : {}),
    ...(input.website !== undefined ? { website: input.website } : {}),
    ...(input.notes !== undefined ? { notes: input.notes } : {}),
  };
}

export class FacilityRecord extends createActiveRecord(FacilityPersistenceSchema, 'facility', {
  softDeleteField: 'deletedAt',
}) {
  /** Tenant-facing list: `internalName` is neither searched nor meant to be shown. */
  static listPaginated(query: PaginationQuery): Promise<PaginatedResult<FacilityRecord>> {
    return this.paginate(query, facilityPaginationConfig);
  }

  static listPaginatedForOperator(query: PaginationQuery): Promise<PaginatedResult<FacilityRecord>> {
    return this.paginate(query, facilityOperatorPaginationConfig);
  }

  static async findByIdOrThrow(id: string, tx?: Prisma.TransactionClient): Promise<FacilityRecord> {
    const record = await this.findByIdUnscoped(id, { tx });
    if (!record) throw new NotFoundException('Facility not found');
    return record;
  }

  static async createOne(input: CreateFacilityInput): Promise<FacilityRecord> {
    await this.ensureNameUnique(input.name);
    const created = await conflictOnUniqueViolation(
      () =>
        this._unscopedDelegate().create({
          data: {
            name: input.name,
            internalName: input.internalName ?? null,
            operator: input.operator ?? null,
            website: input.website ?? null,
            notes: input.notes ?? null,
          },
        }),
      DUPLICATE_MESSAGE,
    );
    return this.fromRow(created);
  }

  static async updateById(id: string, input: UpdateFacilityInput): Promise<FacilityRecord> {
    const existing = await this.findByIdOrThrow(id);
    if (input.name !== undefined) await this.ensureNameUnique(input.name, id);
    existing.set(pickFacilityFields(input));
    await conflictOnUniqueViolation(() => existing.save(), DUPLICATE_MESSAGE);
    return existing;
  }

  static deleteGuarded(id: string): Promise<FacilityRecord> {
    return ActiveRecordRegistry.transaction(async (tx) => {
      await lockFacilityChildWrites(tx, id);
      const record = await this.findByIdOrThrow(id, tx);
      const [colocations, contacts] = await Promise.all([
        tx.colocation.count({ where: { facilityId: id, deletedAt: null } }),
        LiveContactRecord.countFor('facilityId', id, tx),
      ]);
      if (colocations > 0) {
        throw new ConflictException(
          `Facility still has ${String(colocations)} colocation(s); delete or move them first`,
        );
      }
      if (contacts > 0) {
        throw new ConflictException(`Facility still has ${String(contacts)} contact(s); delete them first`);
      }
      await record.delete({ tx });
      return record;
    });
  }

  private static async paginate(
    query: PaginationQuery,
    config: PaginationConfig,
  ): Promise<PaginatedResult<FacilityRecord>> {
    const result = await paginateQuery<FacilityRow>(this._unscopedDelegate(), query, config);
    return { ...result, data: result.data.map((row) => this.fromRow(row)) };
  }

  // The partial unique index on lower(name) where deletedAt IS NULL is the race-safe guarantee.
  private static async ensureNameUnique(name: string, excludeId?: string) {
    const duplicate = await this.findOneUnscoped({
      where: { name: { equals: name, mode: 'insensitive' }, ...(excludeId ? { id: { not: excludeId } } : {}) },
    });
    if (duplicate) throw new ConflictException(DUPLICATE_MESSAGE);
  }
}
