import { ConflictException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry, conflictOnUniqueViolation, createActiveRecord } from '@repo/active-record';
import { paginateQuery, type PaginatedResult, type PaginationQuery } from '@repo/database/pagination';
import { z } from 'zod';

import { LiveContactRecord } from '../contacts/live-contact.record';
import { deriveSlug } from '../slug';
import { manufacturerPaginationConfig } from './manufacturer.pagination';

const DUPLICATE_MESSAGE = 'A manufacturer with this name or slug already exists';

const ManufacturerPersistenceSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string().nullable(),
  description: z.string().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});
export type ManufacturerRow = z.infer<typeof ManufacturerPersistenceSchema>;

export interface CreateManufacturerInput {
  name: string;
  slug?: string | null;
  description?: string | null;
}

export type UpdateManufacturerInput = Partial<CreateManufacturerInput>;

export class ManufacturerRecord extends createActiveRecord(ManufacturerPersistenceSchema, 'manufacturer') {
  static async listPaginated(query: PaginationQuery): Promise<PaginatedResult<ManufacturerRecord>> {
    const result = await paginateQuery<ManufacturerRow>(this._unscopedDelegate(), query, manufacturerPaginationConfig);
    return { ...result, data: result.data.map((row) => this.fromRow(row)) };
  }

  static async findByIdOrThrow(id: string): Promise<ManufacturerRecord> {
    const record = await this.findByIdUnscoped(id);
    if (!record) throw new NotFoundException('Manufacturer not found');
    return record;
  }

  static findByName(name: string): Promise<ManufacturerRecord | null> {
    return this.findOneUnscoped({ where: { name: { equals: name, mode: 'insensitive' } } });
  }

  /** A concurrent create of the same name loses the unique race with a 409; it then reads the winner's row. */
  static async createOrFindByName(name: string): Promise<{ record: ManufacturerRecord; created: boolean }> {
    try {
      return { record: await this.createOne({ name }), created: true };
    } catch (error) {
      if (!(error instanceof ConflictException)) throw error;
      const winner = await this.findByName(name);
      if (!winner) throw error;
      return { record: winner, created: false };
    }
  }

  static async createOne(input: CreateManufacturerInput): Promise<ManufacturerRecord> {
    const slug = input.slug || deriveSlug('Manufacturer', input.name);
    await this.ensureNameUnique(input.name);
    await this.ensureSlugUnique(slug);
    const created = await conflictOnUniqueViolation(
      () =>
        this._unscopedDelegate().create({
          data: { name: input.name, slug, description: input.description ?? undefined },
        }),
      DUPLICATE_MESSAGE,
    );
    return this.fromRow(created);
  }

  static async updateById(id: string, input: UpdateManufacturerInput): Promise<ManufacturerRecord> {
    await this.findByIdOrThrow(id);

    if (input.name !== undefined) await this.ensureNameUnique(input.name, id);
    // '' means "not supplied" (re-derive on rename); null still clears the slug.
    const slug = input.slug
      ? input.slug
      : input.slug === null
        ? null
        : input.name
          ? deriveSlug('Manufacturer', input.name)
          : undefined;
    if (slug) await this.ensureSlugUnique(slug, id);

    const updated = await conflictOnUniqueViolation(
      () =>
        this._unscopedDelegate().update({
          where: { id },
          data: {
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(slug !== undefined ? { slug } : {}),
            ...(input.description !== undefined ? { description: input.description } : {}),
          },
        }),
      DUPLICATE_MESSAGE,
    );
    return this.fromRow(updated);
  }

  static async deleteById(id: string): Promise<ManufacturerRecord> {
    const existing = await this.findByIdOrThrow(id);
    const deviceModels = await ActiveRecordRegistry.client.deviceModel.count({ where: { manufacturerId: id } });
    if (deviceModels > 0) {
      throw new ConflictException(`Manufacturer has ${deviceModels} device model(s); delete or reassign them first`);
    }
    await existing.delete();
    return existing;
  }

  /** Live support contacts per manufacturer id; manufacturers with none are absent. */
  static contactCounts(ids: string[]): Promise<Map<string, number>> {
    return LiveContactRecord.countsFor('manufacturerId', ids);
  }

  private static async ensureNameUnique(name: string, excludeId?: string) {
    const duplicate = await this.findOneUnscoped({
      where: { name: { equals: name, mode: 'insensitive' }, ...(excludeId ? { id: { not: excludeId } } : {}) },
    });
    if (duplicate) throw new ConflictException('A manufacturer with this name already exists');
  }

  private static async ensureSlugUnique(slug: string, excludeId?: string) {
    const duplicate = await this.findOneUnscoped({
      where: { slug, ...(excludeId ? { id: { not: excludeId } } : {}) },
    });
    if (duplicate) throw new ConflictException('A manufacturer with this slug already exists');
  }
}
