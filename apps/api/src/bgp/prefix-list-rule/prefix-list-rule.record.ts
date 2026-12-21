import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry, conflictOnUniqueViolation, createActiveRecord } from '@repo/active-record';
import { PrefixListRuleActionSchema, type PrefixListRuleListQuery } from '@repo/api-client';
import { Prisma } from '@repo/database';
import { paginateQuery, type PaginatedResult } from '@repo/database/pagination';
import { prefixListRuleViolation } from '@repo/utils';
import { NameSummaryRowSchema, nameSummarySelect } from 'src/common/summary-select';
import { z } from 'zod';
import { prefixListRulePaginationConfig } from './prefix-list-rule.pagination';

const SEQUENCE_TAKEN = 'Rule sequence must be unique within the prefix list';

export const PrefixListRulePersistenceSchema = z.object({
  id: z.string(),
  // The column is free text; legacy rows may carry uppercase, anything else is bad data caught at the read.
  action: z.string().toLowerCase().pipe(PrefixListRuleActionSchema),
  prefix: z.string().nullable(),
  ge: z.number().nullable(),
  le: z.number().nullable(),
  sequence: z.number(),
  prefixListId: z.string(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

const prefixListRuleWithListInclude = { prefixList: { select: nameSummarySelect } } as const;

const PrefixListRuleWithListRowSchema = PrefixListRulePersistenceSchema.extend({ prefixList: NameSummaryRowSchema });
export type PrefixListRuleWithListRow = z.infer<typeof PrefixListRuleWithListRowSchema>;

export interface CreatePrefixListRuleInput {
  action: string;
  prefix?: string | null;
  ge?: number | null;
  le?: number | null;
  sequence: number;
  prefixListId: string;
}

export interface UpdatePrefixListRuleInput {
  action?: string;
  prefix?: string | null;
  ge?: number | null;
  le?: number | null;
  sequence?: number;
  prefixListId?: string;
}

export class PrefixListRuleRecord extends createActiveRecord(PrefixListRulePersistenceSchema, 'prefixListRule', {
  tenantField: 'prefixList.organizationId',
  actions: { read: 'network:read', create: 'network:create', update: 'network:update', delete: 'network:delete' },
}) {
  static async listPaginated(query: PrefixListRuleListQuery): Promise<PaginatedResult<PrefixListRuleWithListRow>> {
    this.requireAction('read');
    return paginateQuery<PrefixListRuleWithListRow>(
      this._paginationDelegate<PrefixListRuleWithListRow>({ schema: PrefixListRuleWithListRowSchema }),
      query,
      prefixListRulePaginationConfig,
      { include: prefixListRuleWithListInclude },
    );
  }

  static async findWithListOrThrow(id: string): Promise<PrefixListRuleWithListRow> {
    this.requireAction('read');
    const row = await this._delegate().findFirst({ where: { id }, include: prefixListRuleWithListInclude });
    if (!row) {
      throw new NotFoundException('Prefix list rule not found');
    }
    return PrefixListRuleWithListRowSchema.parse(row);
  }

  static async findByIdOrThrow(id: string, tx?: Prisma.TransactionClient): Promise<PrefixListRuleRecord> {
    this.requireAction('read');
    const record = await this.findOne({ where: { id } }, { tx });
    if (!record) {
      throw new NotFoundException('Prefix list rule not found');
    }
    return record;
  }

  static async create(input: CreatePrefixListRuleInput): Promise<PrefixListRuleRecord> {
    this.requireAction('create');
    const ctx = ActiveRecordRegistry.context;
    if (!ctx) {
      throw new BadRequestException('No active organization in request context');
    }
    return ActiveRecordRegistry.transaction(async (tx) => {
      await lockPrefixListRules(tx, input.prefixListId);
      const parent = await findParentPrefixListOrThrow(tx, input.prefixListId, ctx.organizationId);
      const violation = prefixListRuleViolation(input, parent.family);
      if (violation) throw new BadRequestException(violation.message);
      await this.ensureSequenceUnique(tx, input.prefixListId, input.sequence);

      const created = await conflictOnUniqueViolation(
        () =>
          this._unscopedDelegate(tx).create({
            data: {
              action: input.action,
              prefix: input.prefix ?? undefined,
              ge: input.ge ?? undefined,
              le: input.le ?? undefined,
              sequence: input.sequence,
              prefixListId: input.prefixListId,
            },
          }),
        SEQUENCE_TAKEN,
      );
      return new this(created, 'persisted');
    });
  }

  static async updateById(id: string, input: UpdatePrefixListRuleInput): Promise<PrefixListRuleRecord> {
    this.requireAction('update');
    const ctx = ActiveRecordRegistry.context;
    if (!ctx) {
      throw new BadRequestException('No active organization in request context');
    }
    return ActiveRecordRegistry.transaction(async (tx) => {
      const existing = await this.findByIdOrThrow(id, tx);
      const targetListId = input.prefixListId ?? existing.data.prefixListId;
      await lockPrefixListRules(tx, targetListId);
      const parent = await findParentPrefixListOrThrow(tx, targetListId, ctx.organizationId);
      const violation = prefixListRuleViolation({ ...existing.data, ...input }, parent.family);
      if (violation) throw new BadRequestException(violation.message);

      if (input.sequence !== undefined && input.sequence !== existing.data.sequence) {
        await this.ensureSequenceUnique(tx, targetListId, input.sequence, id);
      }

      const { prefixListId, ...rest } = input;
      const updated = await conflictOnUniqueViolation(
        () =>
          this._unscopedDelegate(tx).update({
            where: { id },
            data: {
              ...rest,
              ...(prefixListId !== undefined ? { prefixListId } : {}),
            },
          }),
        SEQUENCE_TAKEN,
      );
      return new this(updated, 'persisted');
    });
  }

  static async deleteById(id: string): Promise<void> {
    this.requireAction('delete');
    await this.findByIdOrThrow(id);
    const delegate = this._unscopedDelegate();
    await delegate.delete({ where: { id } });
  }

  private static async ensureSequenceUnique(
    tx: Prisma.TransactionClient,
    prefixListId: string,
    sequence: number,
    excludeId?: string,
  ): Promise<void> {
    const existing = await this._unscopedDelegate(tx).findFirst({
      where: {
        prefixListId,
        sequence,
        ...(excludeId ? { id: { not: excludeId } } : {}),
      },
      select: { id: true },
    });
    if (existing) {
      throw new ConflictException(SEQUENCE_TAKEN);
    }
  }
}

// Serializes rule writes against the parent's family change so neither validates against a stale view of the other.
export async function lockPrefixListRules(tx: Prisma.TransactionClient, prefixListId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`prefix-list-rules:${prefixListId}`}))`;
}

async function findParentPrefixListOrThrow(
  tx: Prisma.TransactionClient,
  prefixListId: string,
  callerOrgId: string,
): Promise<{ family: string | null }> {
  const parent = await tx.prefixList.findUnique({
    where: { id: prefixListId, organizationId: callerOrgId },
    select: { family: true },
  });
  if (!parent) {
    throw new NotFoundException('Prefix list not found');
  }
  return parent;
}
