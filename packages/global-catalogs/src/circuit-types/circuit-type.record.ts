import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry, conflictOnUniqueViolation, createActiveRecord } from '@repo/active-record';
import { SLUG_MESSAGE, isSlugUpdateAllowed } from '@repo/api-client';
import { Prisma } from '@repo/database';
import { paginateQuery, type PaginatedResult, type PaginationQuery } from '@repo/database/pagination';
import { z } from 'zod';

import { circuitTypePaginationConfig } from './circuit-type.pagination';

const DUPLICATE_SLUG_MESSAGE = 'Circuit type slug must be unique';

const CircuitTypePersistenceSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  color: z.string().nullable(),
  description: z.string().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});
export type CircuitTypeRow = z.infer<typeof CircuitTypePersistenceSchema>;

export interface CreateCircuitTypeInput {
  name: string;
  slug: string;
  color?: string | null;
  description?: string | null;
}

export type UpdateCircuitTypeInput = Partial<CreateCircuitTypeInput>;

function inUseMessage(circuits: number): string {
  return `Cannot delete circuit type: it is in use by ${circuits} circuit${circuits === 1 ? '' : 's'}.`;
}

// The catalog that `Circuit.circuitTypeId` points at. A circuit's tenant owns the circuit, not its type, so the type has none.
export class CircuitTypeRecord extends createActiveRecord(CircuitTypePersistenceSchema, 'circuitType') {
  static async listPaginated(query: PaginationQuery): Promise<PaginatedResult<CircuitTypeRecord>> {
    const result = await paginateQuery<CircuitTypeRow>(this._unscopedDelegate(), query, circuitTypePaginationConfig);
    return { ...result, data: result.data.map((row) => this.fromRow(row)) };
  }

  static async findByIdOrThrow(id: string): Promise<CircuitTypeRecord> {
    const record = await this.findByIdUnscoped(id);
    if (!record) throw new NotFoundException('Circuit type not found');
    return record;
  }

  static async createOne(input: CreateCircuitTypeInput): Promise<CircuitTypeRecord> {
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

  static async updateById(id: string, input: UpdateCircuitTypeInput): Promise<CircuitTypeRecord> {
    const existing = await this.findByIdOrThrow(id);
    if (!isSlugUpdateAllowed(input.slug, existing.data.slug)) {
      throw new BadRequestException(SLUG_MESSAGE);
    }
    if (input.slug !== undefined) await this.ensureSlugUnique(input.slug, id);

    existing.set({
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.slug !== undefined ? { slug: input.slug } : {}),
      ...(input.color !== undefined ? { color: input.color } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
    });
    await conflictOnUniqueViolation(() => existing.save(), DUPLICATE_SLUG_MESSAGE);
    return existing;
  }

  /** Counts the circuits of every tenant. The foreign key restricts the delete, so a circuit added after the count is a 409 too. */
  static async deleteById(id: string): Promise<CircuitTypeRecord> {
    const existing = await this.findByIdOrThrow(id);
    const circuits = await ActiveRecordRegistry.client.circuit.count({ where: { circuitTypeId: id } });
    if (circuits > 0) throw new ConflictException(inUseMessage(circuits));
    try {
      await existing.delete();
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003') {
        throw new ConflictException('Cannot delete circuit type: it is in use by circuits.');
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
