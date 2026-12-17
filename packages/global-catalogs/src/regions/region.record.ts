import { ConflictException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry, conflictOnUniqueViolation, createActiveRecord } from '@repo/active-record';
import type { GeoJsonMultiPolygon } from '@repo/api-client';
import type { Prisma } from '@repo/database';
import { paginateQuery, type PaginatedResult, type PaginationQuery } from '@repo/database/pagination';
import { z } from 'zod';

import { deriveSlug } from '../slug';
import { regionPaginationConfig } from './region.pagination';

const DUPLICATE_MESSAGE = 'A region with this name or slug already exists';

// `boundary` stays unknown so a corrupt stored geometry reads as an empty boundary, not a 500, and never blocks an edit or a delete.
export const RegionPersistenceSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  description: z.string().nullable(),
  color: z.string().nullable(),
  centroidLat: z.number(),
  centroidLng: z.number(),
  priority: z.number().int(),
  boundary: z.unknown(),
  createdAt: z.date(),
  updatedAt: z.date(),
});
export type RegionRow = z.infer<typeof RegionPersistenceSchema>;

export interface CreateRegionInput {
  name: string;
  slug?: string | null;
  description?: string | null;
  color?: string | null;
  centroidLat: number;
  centroidLng: number;
  priority?: number;
  boundary: GeoJsonMultiPolygon;
}

export type UpdateRegionInput = Partial<CreateRegionInput>;

export class RegionRecord extends createActiveRecord(RegionPersistenceSchema, 'region') {
  static async listPaginated(query: PaginationQuery): Promise<PaginatedResult<RegionRecord>> {
    const result = await paginateQuery<RegionRow>(this._unscopedDelegate(), query, regionPaginationConfig);
    return { ...result, data: result.data.map((row) => this.fromRow(row)) };
  }

  static async findByIdOrThrow(id: string, tx?: Prisma.TransactionClient): Promise<RegionRecord> {
    const record = await this.findByIdUnscoped(id, { tx });
    if (!record) throw new NotFoundException('Region not found');
    return record;
  }

  static async createOne(input: CreateRegionInput, tx?: Prisma.TransactionClient): Promise<RegionRecord> {
    const slug = input.slug || deriveSlug('Region', input.name);
    await this.ensureNameUnique(input.name, undefined, tx);
    await this.ensureSlugUnique(slug, undefined, tx);
    const created = await conflictOnUniqueViolation(
      () =>
        this._unscopedDelegate(tx).create({
          data: {
            name: input.name,
            slug,
            description: input.description ?? null,
            color: input.color ?? null,
            centroidLat: input.centroidLat,
            centroidLng: input.centroidLng,
            priority: input.priority ?? 100,
            boundary: input.boundary,
          },
        }),
      DUPLICATE_MESSAGE,
    );
    return this.fromRow(created);
  }

  static async updateById(id: string, input: UpdateRegionInput, tx?: Prisma.TransactionClient): Promise<RegionRecord> {
    const existing = await this.findByIdOrThrow(id, tx);
    if (input.name !== undefined) await this.ensureNameUnique(input.name, id, tx);

    // null re-derives from the (new) name; an omitted slug follows a rename.
    const slug =
      input.slug !== undefined
        ? input.slug || deriveSlug('Region', input.name ?? existing.data.name)
        : input.name !== undefined
          ? deriveSlug('Region', input.name)
          : undefined;
    if (slug !== undefined) await this.ensureSlugUnique(slug, id, tx);

    existing.set({
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(slug !== undefined ? { slug } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.color !== undefined ? { color: input.color } : {}),
      ...(input.centroidLat !== undefined ? { centroidLat: input.centroidLat } : {}),
      ...(input.centroidLng !== undefined ? { centroidLng: input.centroidLng } : {}),
      ...(input.priority !== undefined ? { priority: input.priority } : {}),
      ...(input.boundary !== undefined ? { boundary: input.boundary } : {}),
    });
    await conflictOnUniqueViolation(() => existing.save({ tx }), DUPLICATE_MESSAGE);
    return existing;
  }

  static deleteById(id: string): Promise<RegionRecord> {
    return ActiveRecordRegistry.transaction(async (tx) => {
      const existing = await this.findByIdOrThrow(id, tx);
      // Zones of every tenant count: an organization's zone blocks the delete even when the caller cannot see it.
      const zoneCount = await tx.zone.count({ where: { regionId: id, deletedAt: null } });
      if (zoneCount > 0) {
        throw new ConflictException(`Cannot delete region: ${String(zoneCount)} zone(s) still reference it`);
      }
      await existing.delete({ tx });
      return existing;
    });
  }

  private static async ensureNameUnique(name: string, excludeId?: string, tx?: Prisma.TransactionClient) {
    const duplicate = await this.findOneUnscoped(
      { where: { name: { equals: name, mode: 'insensitive' }, ...(excludeId ? { id: { not: excludeId } } : {}) } },
      { tx },
    );
    if (duplicate) throw new ConflictException('A region with this name already exists');
  }

  private static async ensureSlugUnique(slug: string, excludeId?: string, tx?: Prisma.TransactionClient) {
    const duplicate = await this.findOneUnscoped(
      { where: { slug, ...(excludeId ? { id: { not: excludeId } } : {}) } },
      { tx },
    );
    if (duplicate) throw new ConflictException('A region with this slug already exists');
  }
}
