import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry, conflictOnUniqueViolation, createActiveRecord } from '@repo/active-record';
import { SLUG_MESSAGE, isSlugUpdateAllowed } from '@repo/api-client';
import { Prisma } from '@repo/database';
import {
  paginateQuery,
  type PaginatedResult,
  type PaginationConfig,
  type PaginationQuery,
} from '@repo/database/pagination';
import { z } from 'zod';

import { providerPaginationConfig } from './provider.pagination';

const DUPLICATE_SLUG_MESSAGE = 'Provider slug must be unique';
const IN_USE_MESSAGE = 'Cannot delete a provider that is referenced by circuits or provider networks';

const ProviderPersistenceSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  description: z.string().nullable(),
  comments: z.string().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});
export type ProviderRow = z.infer<typeof ProviderPersistenceSchema>;

export interface CreateProviderInput {
  name: string;
  slug: string;
  description?: string | null;
  comments?: string | null;
}

export type UpdateProviderInput = Partial<CreateProviderInput>;

// The catalog that `Circuit.providerId` and `ProviderNetwork.providerId` point at. A circuit's tenant owns the circuit, not its provider, so the provider has none.
export class ProviderRecord extends createActiveRecord(ProviderPersistenceSchema, 'provider') {
  static async listPaginated(
    query: PaginationQuery,
    config: PaginationConfig = providerPaginationConfig,
  ): Promise<PaginatedResult<ProviderRecord>> {
    const result = await paginateQuery<ProviderRow>(this._unscopedDelegate(), query, config);
    return { ...result, data: result.data.map((row) => this.fromRow(row)) };
  }

  static async findByIdOrThrow(id: string): Promise<ProviderRecord> {
    const record = await this.findByIdUnscoped(id);
    if (!record) throw new NotFoundException('Provider not found');
    return record;
  }

  static async createOne(input: CreateProviderInput): Promise<ProviderRecord> {
    await this.ensureSlugUnique(input.slug);
    const created = await conflictOnUniqueViolation(
      () =>
        this._unscopedDelegate().create({
          data: {
            name: input.name,
            slug: input.slug,
            description: input.description ?? undefined,
            comments: input.comments ?? undefined,
          },
        }),
      DUPLICATE_SLUG_MESSAGE,
    );
    return this.fromRow(created);
  }

  static async updateById(id: string, input: UpdateProviderInput): Promise<ProviderRecord> {
    const existing = await this.findByIdOrThrow(id);
    if (!isSlugUpdateAllowed(input.slug, existing.data.slug)) {
      throw new BadRequestException(SLUG_MESSAGE);
    }
    if (input.slug !== undefined) await this.ensureSlugUnique(input.slug, id);

    existing.set({
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.slug !== undefined ? { slug: input.slug } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.comments !== undefined ? { comments: input.comments } : {}),
    });
    await conflictOnUniqueViolation(() => existing.save(), DUPLICATE_SLUG_MESSAGE);
    return existing;
  }

  /** Counts the circuits of every tenant. The foreign key restricts the delete, so a circuit added after the count is a 409 too. */
  static async deleteById(id: string): Promise<ProviderRecord> {
    const existing = await this.findByIdOrThrow(id);
    const [circuits, networks] = await Promise.all([
      ActiveRecordRegistry.client.circuit.count({ where: { providerId: id } }),
      ActiveRecordRegistry.client.providerNetwork.count({
        where: { providerId: id },
      }),
    ]);
    if (circuits > 0 || networks > 0) throw new ConflictException(IN_USE_MESSAGE);
    try {
      await existing.delete();
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003') {
        throw new ConflictException(IN_USE_MESSAGE);
      }
      throw error;
    }
    return existing;
  }

  private static async ensureSlugUnique(slug: string, excludeId?: string) {
    const duplicate = await this.findOneUnscoped({
      where: { slug, ...(excludeId ? { id: { not: excludeId } } : {}) },
    });
    if (duplicate) throw new ConflictException(DUPLICATE_SLUG_MESSAGE);
  }
}
