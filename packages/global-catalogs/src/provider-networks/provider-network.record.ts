import { ConflictException, NotFoundException } from '@nestjs/common';
import { conflictOnUniqueViolation, createActiveRecord } from '@repo/active-record';
import {
  paginateQuery,
  type PaginatedResult,
  type PaginationConfig,
  type PaginationQuery,
} from '@repo/database/pagination';
import { z } from 'zod';

import { ProviderRecord } from '../providers/provider.record';
import { providerNetworkPaginationConfig } from './provider-network.pagination';

const DUPLICATE_NAME_MESSAGE = 'Provider network name must be unique per provider';

const ProviderNetworkPersistenceSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  comments: z.string().nullable(),
  providerId: z.string(),
  provider: z.object({ id: z.string(), name: z.string() }),
  createdAt: z.date(),
  updatedAt: z.date(),
});
export type ProviderNetworkRow = z.infer<typeof ProviderNetworkPersistenceSchema>;

const PROVIDER_INCLUDE = {
  provider: { select: { id: true, name: true } },
} as const;

export interface CreateProviderNetworkInput {
  name: string;
  providerId: string;
  description?: string | null;
  comments?: string | null;
}

export type UpdateProviderNetworkInput = Partial<CreateProviderNetworkInput>;

// A network belongs to its provider; its circuits belong to their tenants, so the network has no tenant of its own.
export class ProviderNetworkRecord extends createActiveRecord(ProviderNetworkPersistenceSchema, 'providerNetwork') {
  static async listPaginated(
    query: PaginationQuery,
    config: PaginationConfig = providerNetworkPaginationConfig,
  ): Promise<PaginatedResult<ProviderNetworkRecord>> {
    const result = await paginateQuery<ProviderNetworkRow>(this._unscopedDelegate(), query, config, {
      include: PROVIDER_INCLUDE,
    });
    return { ...result, data: result.data.map((row) => this.fromRow(row)) };
  }

  static async findByIdOrThrow(id: string): Promise<ProviderNetworkRecord> {
    const row = await this._unscopedDelegate().findUnique({
      where: { id },
      include: PROVIDER_INCLUDE,
    });
    if (!row) throw new NotFoundException('Provider network not found');
    return this.fromRow(row);
  }

  static async createOne(input: CreateProviderNetworkInput): Promise<ProviderNetworkRecord> {
    await ProviderRecord.findByIdOrThrow(input.providerId);
    await this.ensureNameUniquePerProvider(input.providerId, input.name);
    const created = await conflictOnUniqueViolation(
      () =>
        this._unscopedDelegate().create({
          data: {
            name: input.name,
            providerId: input.providerId,
            description: input.description ?? undefined,
            comments: input.comments ?? undefined,
          },
          include: PROVIDER_INCLUDE,
        }),
      DUPLICATE_NAME_MESSAGE,
    );
    return this.fromRow(created);
  }

  static async updateById(id: string, input: UpdateProviderNetworkInput): Promise<ProviderNetworkRecord> {
    const existing = await this.findByIdOrThrow(id);
    if (input.providerId !== undefined && input.providerId !== existing.data.providerId) {
      await ProviderRecord.findByIdOrThrow(input.providerId);
    }
    if (input.name !== undefined || input.providerId !== undefined) {
      await this.ensureNameUniquePerProvider(
        input.providerId ?? existing.data.providerId,
        input.name ?? existing.data.name,
        id,
      );
    }

    const updated = await conflictOnUniqueViolation(
      () =>
        this._unscopedDelegate().update({
          where: { id },
          data: {
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(input.providerId !== undefined ? { providerId: input.providerId } : {}),
            ...(input.description !== undefined ? { description: input.description } : {}),
            ...(input.comments !== undefined ? { comments: input.comments } : {}),
          },
          include: PROVIDER_INCLUDE,
        }),
      DUPLICATE_NAME_MESSAGE,
    );
    return this.fromRow(updated);
  }

  /** A termination on the network keeps its circuit and loses the network (the foreign key sets it null). */
  static async deleteById(id: string): Promise<ProviderNetworkRecord> {
    const existing = await this.findByIdOrThrow(id);
    await existing.delete();
    return existing;
  }

  private static async ensureNameUniquePerProvider(providerId: string, name: string, excludeId?: string) {
    const duplicate = await this._unscopedDelegate().findFirst({
      where: {
        providerId,
        name,
        ...(excludeId ? { id: { not: excludeId } } : {}),
      },
      select: { id: true },
    });
    if (duplicate) throw new ConflictException(DUPLICATE_NAME_MESSAGE);
  }
}
