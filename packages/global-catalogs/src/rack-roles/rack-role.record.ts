import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry, conflictOnUniqueViolation, createActiveRecord } from '@repo/active-record';
import { SLUG_MESSAGE, SLUG_PATTERN } from '@repo/api-client';
import type { Prisma } from '@repo/database';
import { paginateQuery, type PaginatedResult, type PaginationQuery } from '@repo/database/pagination';
import { z } from 'zod';

import { rackRolePaginationConfig } from './rack-role.pagination';

const DUPLICATE_SLUG_MESSAGE = 'Rack role slug must be unique';

const RackRolePersistenceSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  color: z.string().nullable(),
  description: z.string().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});
export type RackRoleRow = z.infer<typeof RackRolePersistenceSchema>;

export interface CreateRackRoleInput {
  name: string;
  slug: string;
  color?: string | null;
  description?: string | null;
}

export type UpdateRackRoleInput = Partial<CreateRackRoleInput>;

// The `DcimRackRole` catalog that `Rack.roleId` points at. A rack's tenant owns the rack, not the role, so the role has none.
export class RackRoleRecord extends createActiveRecord(RackRolePersistenceSchema, 'dcimRackRole') {
  static async listPaginated(query: PaginationQuery): Promise<PaginatedResult<RackRoleRecord>> {
    const result = await paginateQuery<RackRoleRow>(this._unscopedDelegate(), query, rackRolePaginationConfig);
    return { ...result, data: result.data.map((row) => this.fromRow(row)) };
  }

  static async findByIdOrThrow(id: string, tx?: Prisma.TransactionClient): Promise<RackRoleRecord> {
    const record = await this.findByIdUnscoped(id, { tx });
    if (!record) throw new NotFoundException('Rack role not found');
    return record;
  }

  static async createOne(input: CreateRackRoleInput): Promise<RackRoleRecord> {
    await this.ensureSlugUnique(input.slug);
    const created = await conflictOnUniqueViolation(
      () =>
        this._unscopedDelegate().create({
          data: {
            name: input.name,
            slug: input.slug,
            color: input.color ?? undefined,
            description: input.description ?? undefined,
          },
        }),
      DUPLICATE_SLUG_MESSAGE,
    );
    return this.fromRow(created);
  }

  static async updateById(id: string, input: UpdateRackRoleInput): Promise<RackRoleRecord> {
    const existing = await this.findByIdOrThrow(id);

    if (input.slug !== undefined) {
      // Only a changed slug must be kebab-case, so a role with a legacy slug stays editable.
      if (input.slug !== existing.data.slug.trim() && !SLUG_PATTERN.test(input.slug)) {
        throw new BadRequestException(SLUG_MESSAGE);
      }
      await this.ensureSlugUnique(input.slug, id);
    }

    existing.set({
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.slug !== undefined ? { slug: input.slug } : {}),
      ...(input.color !== undefined ? { color: input.color } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
    });
    await conflictOnUniqueViolation(() => existing.save(), DUPLICATE_SLUG_MESSAGE);
    return existing;
  }

  /** `Rack.roleId` is ON DELETE SET NULL, so a delete is refused while a live rack of any tenant still has the role. */
  static deleteById(id: string): Promise<RackRoleRecord> {
    return ActiveRecordRegistry.transaction(async (tx) => {
      // FOR UPDATE conflicts with the FOR KEY SHARE lock that the foreign key check of a rack write takes on this row.
      await tx.$executeRaw`SELECT id FROM "DcimRackRole" WHERE id = ${id} FOR UPDATE`;
      const existing = await this.findByIdOrThrow(id, tx);
      const racks = await tx.rack.count({ where: { roleId: id, deletedAt: null } });
      if (racks > 0) {
        throw new ConflictException(`Cannot delete rack role: ${String(racks)} rack(s) use it; reassign them first`);
      }
      await existing.delete({ tx });
      return existing;
    });
  }

  private static async ensureSlugUnique(slug: string, excludeId?: string) {
    const duplicate = await this.findOneUnscoped({
      where: { slug, ...(excludeId ? { id: { not: excludeId } } : {}) },
    });
    if (duplicate) throw new ConflictException(DUPLICATE_SLUG_MESSAGE);
  }
}
