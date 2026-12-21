import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import {
  ActiveRecordRegistry,
  conflictOnUniqueViolation,
  createActiveRecord,
  type SaveOptions,
} from '@repo/active-record';
import type { CircuitListQuery } from '@repo/api-client';
import { CableTerminationType, CircuitStatus, circuitTerminationFilters, TagObjectType } from '@repo/database';
import type { PaginatedResult } from '@repo/database/pagination';
import { paginateQuery } from '@repo/database/pagination';
import { hasCableEnd } from '@repo/device-domain';
import { parseCircuitTypeGroupCounts } from '@repo/global-catalogs';
import { deleteObjectTagAssignments, taggedWhereClause } from '@repo/tags';
import { BgpSessionRecord } from 'src/bgp/bgp-session/bgp-session.record';
import { NameSummaryRowSchema, nameSummarySelect } from 'src/common/summary-select';
import { z } from 'zod';
import {
  circuitTerminationInclude,
  CircuitTerminationPersistenceSchema,
} from '../circuit-termination/circuit-termination.record';
import { circuitPaginationConfig } from './circuit.pagination';

function circuitInclude() {
  return {
    provider: { select: nameSummarySelect },
    circuitType: { select: { ...nameSummarySelect, color: true } },
    organization: { select: nameSummarySelect },
    terminations: { where: { deletedAt: null }, include: circuitTerminationInclude, orderBy: { termSide: 'asc' } },
    _count: { select: { bgpSessions: { where: BgpSessionRecord.scopedWhere() } } },
  } as const;
}

const DUPLICATE_CID_MESSAGE = 'Circuit ID must be unique';

export const CircuitPersistenceSchema = z.object({
  id: z.string(),
  cid: z.string(),
  status: z.nativeEnum(CircuitStatus),
  installDate: z.date().nullable(),
  terminationDate: z.date().nullable(),
  commitRate: z.number().nullable(),
  description: z.string().nullable(),
  comments: z.string().nullable(),
  providerId: z.string(),
  circuitTypeId: z.string(),
  organizationId: z.string().nullable(),
  provider: NameSummaryRowSchema,
  circuitType: NameSummaryRowSchema.extend({ color: z.string().nullable() }),
  organization: NameSummaryRowSchema.nullable(),
  terminations: z.array(CircuitTerminationPersistenceSchema),
  _count: z.object({ bgpSessions: z.number() }),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export interface CreateCircuitInput {
  cid: string;
  status?: CircuitStatus;
  installDate?: Date | null;
  terminationDate?: Date | null;
  commitRate?: number | null;
  description?: string | null;
  comments?: string | null;
  providerId: string;
  circuitTypeId: string;
}

export interface UpdateCircuitInput {
  cid?: string;
  status?: CircuitStatus;
  installDate?: Date | null;
  terminationDate?: Date | null;
  commitRate?: number | null;
  description?: string | null;
  comments?: string | null;
  providerId?: string;
  circuitTypeId?: string;
}

export class CircuitRecord extends createActiveRecord(CircuitPersistenceSchema, 'circuit', {
  tenantField: 'organizationId',
  actions: { read: 'network:read', create: 'network:create', update: 'network:update', delete: 'network:delete' },
}) {
  static async listPaginated(query: CircuitListQuery): Promise<PaginatedResult<CircuitRecord>> {
    this.requireAction('read');
    const result = await paginateQuery<z.infer<typeof CircuitPersistenceSchema>>(
      this._delegate(),
      query,
      circuitPaginationConfig,
      {
        where: {
          ...(await taggedWhereClause(ActiveRecordRegistry.client, TagObjectType.CIRCUIT, query.tagId)),
          AND: circuitTerminationFilters(query),
        },
        include: circuitInclude(),
      },
    );
    return {
      ...result,
      data: result.data.map((row) => this.fromRow(row)),
    };
  }

  static async findById(
    id: string,
    opts?: Pick<SaveOptions, 'tx'> & { includeDeleted?: boolean },
  ): Promise<CircuitRecord | null> {
    this.requireAction('read');
    return this.findOne({ where: { id }, include: circuitInclude() }, opts);
  }

  static async findByIdOrThrow(id: string): Promise<CircuitRecord> {
    const record = await this.findById(id);
    if (!record) {
      throw new NotFoundException('Circuit not found');
    }
    return record;
  }

  static async create(input: CreateCircuitInput): Promise<CircuitRecord> {
    this.requireAction('create');
    const ctx = ActiveRecordRegistry.context;
    if (!ctx) {
      throw new BadRequestException('No active organization in request context');
    }
    const delegate = this._unscopedDelegate();
    const created = await conflictOnUniqueViolation(
      () =>
        delegate.create({
          data: { ...buildCircuitCreateData(input), organizationId: ctx.organizationId },
          include: circuitInclude(),
        }),
      DUPLICATE_CID_MESSAGE,
    );
    return new this(created, 'persisted');
  }

  static async updateById(id: string, input: UpdateCircuitInput): Promise<CircuitRecord> {
    this.requireAction('update');
    const existing = await this.findByIdOrThrow(id);
    const delegate = this._unscopedDelegate();

    const {
      providerId,
      circuitTypeId,
      organizationId: _ignoreOrgId,
      ...rest
    } = input as UpdateCircuitInput & { organizationId?: unknown };

    const updated = await conflictOnUniqueViolation(
      () =>
        delegate.update({
          where: { id, organizationId: existing.data.organizationId },
          data: {
            ...rest,
            ...(providerId !== undefined ? { providerId } : {}),
            ...(circuitTypeId !== undefined ? { circuitTypeId } : {}),
          },
          include: circuitInclude(),
        }),
      DUPLICATE_CID_MESSAGE,
    );
    return new this(updated, 'persisted');
  }

  static async countByCircuitTypeIds(circuitTypeIds: string[]): Promise<Map<string, number>> {
    if (circuitTypeIds.length === 0) return new Map();
    const rows = await this._delegate().groupBy({
      by: ['circuitTypeId'],
      where: { circuitTypeId: { in: circuitTypeIds } },
      _count: { _all: true },
    });
    return parseCircuitTypeGroupCounts(rows);
  }

  static async deleteById(id: string): Promise<void> {
    this.requireAction('delete');
    const existing = await this.findByIdOrThrow(id);
    const sideIds = existing.data.terminations.map((termination) => termination.id);
    if (await hasCableEnd(ActiveRecordRegistry.client, CableTerminationType.CIRCUIT_TERMINATION, sideIds)) {
      throw new ConflictException('Cannot delete a circuit with a cable attached to one of its terminations');
    }
    await ActiveRecordRegistry.client.$transaction(async (tx) => {
      await deleteObjectTagAssignments(tx, TagObjectType.CIRCUIT, id);
      await existing.delete({ tx });
    });
  }
}

export function buildCircuitCreateData(input: CreateCircuitInput) {
  return {
    cid: input.cid,
    status: input.status ?? undefined,
    installDate: input.installDate ?? undefined,
    terminationDate: input.terminationDate ?? undefined,
    commitRate: input.commitRate ?? undefined,
    description: input.description ?? undefined,
    comments: input.comments ?? undefined,
    providerId: input.providerId,
    circuitTypeId: input.circuitTypeId,
  };
}
