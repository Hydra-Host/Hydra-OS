import type { EventLogFilterQuery } from '@repo/api-client';
import { Prisma, type RequestSource } from '@repo/database';

/** Stored but hidden by default, so the feed reads as human activity rather than machine noise. */
const HIDDEN_ACTOR_TYPES: readonly RequestSource[] = ['DEVICE', 'SYSTEM'];

/** One normalized description of a filtered slice, compiled to a Prisma `where` for the offset browse
 *  and to SQL for the keyset export, so the two paths cannot answer the same query differently. */
export interface EventLogFilter {
  organizationId: string;
  actionKey?: string;
  resource?: string;
  tier?: EventLogFilterQuery['tier'];
  durability?: EventLogFilterQuery['durability'];
  actorId?: string;
  actorType?: RequestSource;
  hiddenActorTypes?: readonly RequestSource[];
  outcome?: EventLogFilterQuery['outcome'];
  targetId?: string;
  from?: Date;
  to?: Date;
  /** Keyset export only: rows of this action recorded by one pull, named by the hash in their metadata, are left out of the scan. */
  excludePull?: { actionKey: string; pullHash: string };
}

export function toEventLogFilter(organizationId: string, query: EventLogFilterQuery): EventLogFilter {
  return {
    ...toActorFilter(query),
    organizationId,
    ...(query.actionKey ? { actionKey: query.actionKey } : {}),
    ...(query.resource ? { resource: query.resource } : {}),
    ...(query.tier ? { tier: query.tier } : {}),
    ...(query.durability ? { durability: query.durability } : {}),
    ...(query.actorId ? { actorId: query.actorId } : {}),
    ...(query.outcome ? { outcome: query.outcome } : {}),
    ...(query.targetId ? { targetId: query.targetId } : {}),
    ...(query.from ? { from: query.from } : {}),
    ...(query.to ? { to: query.to } : {}),
  };
}

/** `actorType` narrows within the visible rows; it never lifts the default exclusion, so
 *  `actorType=DEVICE` without `includeSystemActors` matches nothing, as the contract promises. */
function toActorFilter(query: EventLogFilterQuery): Pick<EventLogFilter, 'actorType' | 'hiddenActorTypes'> {
  return {
    ...(query.actorType ? { actorType: query.actorType } : {}),
    ...(query.includeSystemActors ? {} : { hiddenActorTypes: HIDDEN_ACTOR_TYPES }),
  };
}

export function toEventLogWhere(filter: EventLogFilter): Prisma.EventLogWhereInput {
  const where: Prisma.EventLogWhereInput = {
    organizationId: filter.organizationId,
    ...(filter.actionKey ? { actionKey: filter.actionKey } : {}),
    ...(filter.resource ? { resource: filter.resource } : {}),
    ...(filter.tier ? { tier: filter.tier } : {}),
    ...(filter.durability ? { durability: filter.durability } : {}),
    ...(filter.actorId ? { actorId: filter.actorId } : {}),
    ...(filter.outcome ? { outcome: filter.outcome } : {}),
    ...(filter.targetId ? { targetId: filter.targetId } : {}),
    ...toActorTypeWhere(filter),
  };

  if (filter.from || filter.to) {
    where.createdAt = { ...(filter.from ? { gte: filter.from } : {}), ...(filter.to ? { lte: filter.to } : {}) };
  }

  return where;
}

/** Both actor predicates share one `actorType` key, so they merge into a single filter object. */
function toActorTypeWhere(filter: EventLogFilter): Prisma.EventLogWhereInput {
  if (!filter.actorType && !filter.hiddenActorTypes) return {};
  return {
    actorType: {
      ...(filter.actorType ? { equals: filter.actorType } : {}),
      ...(filter.hiddenActorTypes ? { notIn: [...filter.hiddenActorTypes] } : {}),
    },
  };
}

/** Enum columns need an explicit cast: the driver binds every filter value as text. */
export function toEventLogSqlConditions(filter: EventLogFilter): Prisma.Sql[] {
  const conditions = [Prisma.sql`"organizationId" = ${filter.organizationId}`];

  if (filter.actionKey) conditions.push(Prisma.sql`"actionKey" = ${filter.actionKey}`);
  if (filter.resource) conditions.push(Prisma.sql`"resource" = ${filter.resource}`);
  if (filter.tier) conditions.push(Prisma.sql`"tier" = ${filter.tier}::"EventTier"`);
  if (filter.durability) conditions.push(Prisma.sql`"durability" = ${filter.durability}::"EventDurability"`);
  if (filter.actorId) conditions.push(Prisma.sql`"actorId" = ${filter.actorId}`);
  if (filter.outcome) conditions.push(Prisma.sql`"outcome" = ${filter.outcome}::"EventOutcome"`);
  if (filter.targetId) conditions.push(Prisma.sql`"targetId" = ${filter.targetId}`);
  if (filter.actorType) conditions.push(Prisma.sql`"actorType" = ${filter.actorType}::"RequestSource"`);
  if (filter.hiddenActorTypes) {
    const hidden = filter.hiddenActorTypes.map((value) => Prisma.sql`${value}::"RequestSource"`);
    conditions.push(Prisma.sql`"actorType" NOT IN (${Prisma.join(hidden)})`);
  }
  if (filter.excludePull) {
    const { actionKey, pullHash } = filter.excludePull;
    conditions.push(
      Prisma.sql`NOT ("actionKey" = ${actionKey} AND "metadata"->>'pullHash' IS NOT DISTINCT FROM ${pullHash}::text)`,
    );
  }
  if (filter.from) conditions.push(Prisma.sql`"createdAt" >= ${filter.from}`);
  if (filter.to) conditions.push(Prisma.sql`"createdAt" <= ${filter.to}`);

  return conditions;
}
