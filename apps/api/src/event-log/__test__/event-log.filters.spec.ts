import type { EventLogFilterQuery } from '@repo/api-client';
import { Prisma, type RequestSource } from '@repo/database';
import { describe, expect, it } from 'vitest';
import {
  toEventLogFilter,
  toEventLogSqlConditions,
  toEventLogWhere,
  type EventLogFilter,
} from '../event-log.filters';

const ORGANIZATION_ID = 'org-1';

const HIDDEN: readonly RequestSource[] = ['DEVICE', 'SYSTEM'];

const sqlOf = (query: EventLogFilterQuery) =>
  Prisma.join(toEventLogSqlConditions(toEventLogFilter(ORGANIZATION_ID, query)), ' AND ').sql;

const valuesOf = (query: EventLogFilterQuery) =>
  Prisma.join(toEventLogSqlConditions(toEventLogFilter(ORGANIZATION_ID, query)), ' AND ').values;

const whereOf = (query: EventLogFilterQuery) => toEventLogWhere(toEventLogFilter(ORGANIZATION_ID, query));

describe('event-log filter actor predicates', () => {
  it('keeps the default exclusion under an explicit hidden actorType, so nothing matches', () => {
    const filter = toEventLogFilter(ORGANIZATION_ID, { actorType: 'DEVICE' });

    expect(filter.hiddenActorTypes).toEqual(HIDDEN);
    expect(toEventLogWhere(filter).actorType).toEqual({ equals: 'DEVICE', notIn: ['DEVICE', 'SYSTEM'] });
    expect(sqlOf({ actorType: 'DEVICE' })).toContain('"actorType" = ?::"RequestSource" AND "actorType" NOT IN');
  });

  it('narrows to the explicit actorType alone once system actors are included', () => {
    const query: EventLogFilterQuery = { actorType: 'SYSTEM', includeSystemActors: true };

    expect(whereOf(query).actorType).toEqual({ equals: 'SYSTEM' });
    expect(sqlOf(query)).not.toContain('NOT IN');
    expect(valuesOf(query)).toEqual([ORGANIZATION_ID, 'SYSTEM']);
  });

  it('compiles a hand-built filter with both predicates the same way in both paths', () => {
    const filter: EventLogFilter = { organizationId: ORGANIZATION_ID, actorType: 'UI', hiddenActorTypes: HIDDEN };

    expect(toEventLogWhere(filter).actorType).toEqual({ equals: 'UI', notIn: ['DEVICE', 'SYSTEM'] });
    expect(toEventLogSqlConditions(filter).filter((c) => c.sql.includes('actorType'))).toHaveLength(2);
  });
});

describe('event-log filter compilation', () => {
  it('pins the organization in both compilations', () => {
    expect(whereOf({}).organizationId).toBe(ORGANIZATION_ID);
    expect(sqlOf({})).toContain('"organizationId" = ?');
    expect(valuesOf({})[0]).toBe(ORGANIZATION_ID);
  });

  it('hides device and system actors by default in both compilations', () => {
    expect(whereOf({}).actorType).toEqual({ notIn: ['DEVICE', 'SYSTEM'] });
    expect(sqlOf({})).toContain('"actorType" NOT IN');
    expect(valuesOf({})).toEqual([ORGANIZATION_ID, 'DEVICE', 'SYSTEM']);
  });

  it('drops the hidden-actor exclusion when system actors are requested', () => {
    expect(whereOf({ includeSystemActors: true }).actorType).toBeUndefined();
    expect(sqlOf({ includeSystemActors: true })).not.toContain('NOT IN');
  });

  it('compiles a createdAt window in both compilations', () => {
    const from = new Date('2026-08-01T00:00:00.000Z');
    const to = new Date('2026-08-02T00:00:00.000Z');

    expect(whereOf({ from, to, includeSystemActors: true }).createdAt).toEqual({ gte: from, lte: to });
    expect(sqlOf({ from, to, includeSystemActors: true })).toContain('"createdAt" >= ? AND "createdAt" <= ?');
  });

  it('casts every enum column so a text-bound parameter still compares', () => {
    const query: EventLogFilterQuery = { tier: 'EVIDENCE', durability: 'ATOMIC', outcome: 'DENIED' };

    expect(sqlOf(query)).toContain('"tier" = ?::"EventTier"');
    expect(sqlOf(query)).toContain('"durability" = ?::"EventDurability"');
    expect(sqlOf(query)).toContain('"outcome" = ?::"EventOutcome"');
  });

  it('compiles every named filter into both representations', () => {
    const query: EventLogFilterQuery = {
      actionKey: 'member.removed',
      resource: 'member',
      tier: 'EVIDENCE',
      durability: 'ATOMIC',
      actorId: 'u-1',
      actorType: 'UI',
      outcome: 'SUCCEEDED',
      targetId: 'm-1',
      from: new Date('2026-08-01T00:00:00.000Z'),
      to: new Date('2026-08-02T00:00:00.000Z'),
    };

    expect(Object.keys(whereOf(query)).sort()).toEqual(
      ['organizationId', 'actionKey', 'resource', 'tier', 'durability', 'actorId', 'outcome', 'targetId', 'actorType', 'createdAt'].sort(),
    );
    expect(valuesOf(query)).toHaveLength(13);
  });
});

describe('event-log filter pull exclusion', () => {
  const base: EventLogFilter = { organizationId: ORGANIZATION_ID };

  it('compiles an exclusion of one action recorded by one pull in the keyset path', () => {
    const conditions = toEventLogSqlConditions({
      ...base,
      excludePull: { actionKey: 'event-log.exported', pullHash: 'abc' },
    });
    const joined = Prisma.join(conditions, ' AND ');

    expect(joined.sql).toContain(`NOT ("actionKey" = ? AND "metadata"->>'pullHash' IS NOT DISTINCT FROM ?::text)`);
    expect(joined.values).toEqual([ORGANIZATION_ID, 'event-log.exported', 'abc']);
  });

  it('adds nothing when no exclusion is set', () => {
    expect(Prisma.join(toEventLogSqlConditions(base), ' AND ').sql).not.toContain('IS NOT DISTINCT FROM');
  });
});
