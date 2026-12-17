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

import { lockColocationZoneWrites, lockFacilityChildWrites } from '../advisory-locks';
import { LiveContactRecord } from '../contacts/live-contact.record';
import { FacilityRecord } from '../facilities/facility.record';
import { colocationOperatorPaginationConfig, colocationPaginationConfig } from './colocation.pagination';

const DUPLICATE_MESSAGE = 'A colocation with this name already exists in this facility';

const NameSummaryRowSchema = z.object({ id: z.string(), name: z.string() });

// `facility` is required: every finder filters by facilityId and the policy include loads it on every read.
const ColocationPersistenceSchema = z.object({
  id: z.string(),
  name: z.string(),
  internalName: z.string().nullable(),
  notes: z.string().nullable(),
  facilityId: z.string().nullable(),
  facility: NameSummaryRowSchema,
  createdAt: z.date(),
  updatedAt: z.date(),
  deletedAt: z.date().nullable(),
});
export type ColocationRow = z.infer<typeof ColocationPersistenceSchema>;

const ColocationSiteSchema = z.object({
  id: z.string(),
  name: z.string(),
  facility: z.object({ id: z.string(), name: z.string(), deletedAt: z.date().nullable() }).nullable(),
});
export type ColocationSite = z.infer<typeof ColocationSiteSchema>;

const ZoneGroupCountRowSchema = z.object({
  colocationId: z.string().nullable().optional(),
  _count: z.object({ _all: z.number() }),
});

const facilityInclude = { facility: { select: { id: true, name: true } } };

export interface CreateColocationInput {
  name: string;
  internalName?: string | null;
  notes?: string | null;
}

export type UpdateColocationInput = Partial<CreateColocationInput>;

// Only keys present in the input: `record.set()` would otherwise null omitted fields on a partial update.
function pickColocationFields(input: UpdateColocationInput) {
  return {
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.internalName !== undefined ? { internalName: input.internalName } : {}),
    ...(input.notes !== undefined ? { notes: input.notes } : {}),
  };
}

export class ColocationRecord extends createActiveRecord(ColocationPersistenceSchema, 'colocation', {
  softDeleteField: 'deletedAt',
  include: facilityInclude,
}) {
  /** Tenant-facing list: `internalName` is neither searched nor meant to be shown. */
  static listPaginatedByFacility(
    facilityId: string,
    query: PaginationQuery,
  ): Promise<PaginatedResult<ColocationRecord>> {
    return this.paginate(facilityId, query, colocationPaginationConfig);
  }

  static listPaginatedByFacilityForOperator(
    facilityId: string,
    query: PaginationQuery,
  ): Promise<PaginatedResult<ColocationRecord>> {
    return this.paginate(facilityId, query, colocationOperatorPaginationConfig);
  }

  // Scoped by facility so a colocation cannot be reached through a sibling facility's URL.
  static async findInFacilityOrThrow(
    facilityId: string,
    colocationId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<ColocationRecord> {
    const record = await this.findOneUnscoped({ where: { id: colocationId, facilityId } }, { tx });
    if (!record) throw new NotFoundException('Colocation not found');
    return record;
  }

  /** The facility is re-read under its lock: a concurrent facility delete would otherwise leave a colocation under a soft-deleted parent. */
  static createInFacility(facilityId: string, input: CreateColocationInput): Promise<ColocationRecord> {
    return ActiveRecordRegistry.transaction(async (tx) => {
      await lockFacilityChildWrites(tx, facilityId);
      await FacilityRecord.findByIdOrThrow(facilityId, tx);
      return this.createOne(facilityId, input, tx);
    });
  }

  static async createOne(
    facilityId: string,
    input: CreateColocationInput,
    tx?: Prisma.TransactionClient,
  ): Promise<ColocationRecord> {
    await this.ensureNameUnique(facilityId, input.name, undefined, tx);
    const created = await conflictOnUniqueViolation(
      () =>
        this._unscopedDelegate(tx).create({
          data: {
            facilityId,
            name: input.name,
            internalName: input.internalName ?? null,
            notes: input.notes ?? null,
          },
          include: facilityInclude,
        }),
      DUPLICATE_MESSAGE,
    );
    return this.fromRow(created);
  }

  static async updateInFacility(
    facilityId: string,
    colocationId: string,
    input: UpdateColocationInput,
  ): Promise<ColocationRecord> {
    await this.findInFacilityOrThrow(facilityId, colocationId);
    if (input.name !== undefined) await this.ensureNameUnique(facilityId, input.name, colocationId);
    const updated = await conflictOnUniqueViolation(
      () =>
        this._unscopedDelegate().update({
          where: { id: colocationId },
          data: pickColocationFields(input),
          include: facilityInclude,
        }),
      DUPLICATE_MESSAGE,
    );
    return this.fromRow(updated);
  }

  /** Count-then-delete is atomic against a zone attach, which takes the same lock; the FK cannot help on a soft delete. */
  static deleteGuarded(facilityId: string, colocationId: string): Promise<ColocationRecord> {
    return ActiveRecordRegistry.transaction(async (tx) => {
      await lockColocationZoneWrites(tx, colocationId);
      const record = await this.findInFacilityOrThrow(facilityId, colocationId, tx);
      // Zones are counted across all tenants on purpose: another organization's zone still blocks the delete.
      const [zones, contacts] = await Promise.all([
        tx.zone.count({ where: { colocationId, deletedAt: null } }),
        LiveContactRecord.countFor('colocationId', colocationId, tx),
      ]);
      if (zones > 0) {
        throw new ConflictException(`Colocation still has ${String(zones)} zone(s) attached; detach them first`);
      }
      if (contacts > 0) {
        throw new ConflictException(`Colocation still has ${String(contacts)} contact(s); delete them first`);
      }
      await record.delete({ tx });
      return record;
    });
  }

  /** The colocation a zone is linked to and its facility; null when the colocation is soft-deleted, so a dangling link reads as no owner. */
  static async findLiveSiteById(id: string, tx?: Prisma.TransactionClient): Promise<ColocationSite | null> {
    const row = await this._unscopedDelegate(tx).findUnique({
      where: { id },
      select: { id: true, name: true, facility: { select: { id: true, name: true, deletedAt: true } } },
    });
    return row ? ColocationSiteSchema.parse(row) : null;
  }

  /** Live support contacts per colocation id; colocations with none are absent. */
  static contactCounts(ids: string[]): Promise<Map<string, number>> {
    return LiveContactRecord.countsFor('colocationId', ids);
  }

  /** Live zones of every tenant per colocation id: operator views only, since a tenant must count just the zones it can see. */
  static async zoneCountsAcrossTenants(ids: string[]): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    if (ids.length === 0) return counts;
    const rows = await ActiveRecordRegistry.client.zone.groupBy({
      by: ['colocationId'],
      where: { colocationId: { in: ids }, deletedAt: null },
      _count: { _all: true },
    });
    for (const row of ZoneGroupCountRowSchema.array().parse(rows)) {
      if (row.colocationId) counts.set(row.colocationId, row._count._all);
    }
    return counts;
  }

  private static async paginate(
    facilityId: string,
    query: PaginationQuery,
    config: PaginationConfig,
  ): Promise<PaginatedResult<ColocationRecord>> {
    const result = await paginateQuery<ColocationRow>(this._unscopedDelegate(), query, config, {
      where: { facilityId },
      include: facilityInclude,
    });
    return { ...result, data: result.data.map((row) => this.fromRow(row)) };
  }

  // The partial unique index on (facilityId, lower(name)) where deletedAt IS NULL is the race-safe guarantee.
  private static async ensureNameUnique(
    facilityId: string,
    name: string,
    excludeId?: string,
    tx?: Prisma.TransactionClient,
  ) {
    const duplicate = await this._unscopedDelegate(tx).findFirst({
      where: {
        facilityId,
        name: { equals: name, mode: 'insensitive' },
        ...(excludeId ? { id: { not: excludeId } } : {}),
      },
    });
    if (duplicate) throw new ConflictException(DUPLICATE_MESSAGE);
  }
}
