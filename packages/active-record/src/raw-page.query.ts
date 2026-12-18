import { Prisma, type PrismaClient } from '@repo/database';
import type {
  AdvancedFilterFieldConfig,
  FilterOperator,
  PaginatedResult,
  PaginationConfig,
  PaginationQuery,
  SortTerm,
} from '@repo/database/pagination';
import {
  buildPaginatedResponse,
  defaultSortTerms,
  isNoneSelector,
  resolvePageSize,
  resolveQueryFilters,
  resolveSortTerms,
  yesNoWanted,
} from '@repo/database/pagination';

// Raw-SQL twins of paginateQuery's filter/search/sort/page handling, for lists whose scope
// predicate Prisma cannot express (a CTE, or an IN-subquery too large for bind parameters).

export interface RawIdPage {
  ids: string[];
  totalItems: number;
}

const SAFE_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function rawTable(name: string): Prisma.Sql {
  if (!SAFE_IDENTIFIER.test(name)) {
    throw new Error(`Unsafe table name: ${name}`);
  }
  return Prisma.raw(`"${name}"`);
}

export function rawColumn(alias: string, name: string): Prisma.Sql {
  if (!SAFE_IDENTIFIER.test(alias)) {
    throw new Error(`Unsafe table alias in pagination config: ${alias}`);
  }
  if (!SAFE_IDENTIFIER.test(name)) {
    throw new Error(`Unsafe column name in pagination config: ${name}`);
  }
  return Prisma.raw(`${alias}."${name}"`);
}

/** A config path: a column of the base alias, or `relation.column` through `relationAliases` (e.g. `device.name`). */
function rawPath(alias: string, path: string, relationAliases: Record<string, string>): Prisma.Sql {
  const [relation = path, column] = path.split('.');
  if (column === undefined) return rawColumn(alias, relation);
  const relationAlias = relationAliases[relation];
  if (!relationAlias) throw new Error(`No table alias for relation in pagination config: ${relation}`);
  return rawColumn(relationAlias, column);
}

export function containsPattern(search: string): string {
  return `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

const COMPARISONS: Record<Exclude<FilterOperator, 'contains' | 'neq'>, string> = {
  eq: '=',
  gt: '>',
  gte: '>=',
  lt: '<',
  lte: '<=',
};

/** Column and bound value as paginateQuery compares them: case-insensitive strings, parsed numbers and dates. */
function comparable(column: Prisma.Sql, value: string, config: AdvancedFilterFieldConfig) {
  switch (config.type) {
    case 'number': {
      const number = Number(value) * (config.valueMultiplier ?? 1);
      return Number.isNaN(number) ? null : { lhs: column, rhs: number };
    }
    case 'date': {
      const date = new Date(value);
      return Number.isNaN(date.getTime()) ? null : { lhs: column, rhs: date };
    }
    case 'string':
      return { lhs: Prisma.sql`lower(${column}::text)`, rhs: value.toLowerCase() };
    case 'enum':
      return { lhs: Prisma.sql`${column}::text`, rhs: value };
  }
}

// Twin of paginateQuery's noneCondition: the sentinel selects unset, which is null or empty.
function rawNoneCondition(operator: 'eq' | 'neq', column: Prisma.Sql) {
  const unset = Prisma.sql`(${column} IS NULL OR ${column}::text = '')`;
  return operator === 'eq' ? unset : Prisma.sql`NOT ${unset}`;
}

// SQL twin of paginateQuery's `filters` operators, including its valueMultiplier buckets and optionalRelation `neq`.
function advancedCondition(
  column: Prisma.Sql,
  operator: FilterOperator,
  value: string,
  config: AdvancedFilterFieldConfig,
) {
  if (isNoneSelector(config, operator, value)) {
    return rawNoneCondition(operator === 'eq' ? 'eq' : 'neq', column);
  }
  if (operator === 'eq' && config.allowedValues && !config.allowedValues.includes(value)) return null;
  if (config.type === 'boolean') {
    const wanted = yesNoWanted(operator, value);
    return wanted === null ? null : Prisma.sql`${column} = ${wanted}`;
  }
  if (operator === 'contains') return Prisma.sql`${column}::text ILIKE ${containsPattern(value)} ESCAPE '\\'`;
  const bound = comparable(column, value, config);
  if (!bound) return null;
  const { lhs, rhs } = bound;
  if (config.valueMultiplier !== undefined && typeof rhs === 'number' && (operator === 'eq' || operator === 'neq')) {
    const [lo, hi] = [rhs - config.valueMultiplier / 2, rhs + config.valueMultiplier / 2];
    return operator === 'eq'
      ? Prisma.sql`(${lhs} >= ${lo} AND ${lhs} < ${hi})`
      : Prisma.sql`(${lhs} < ${lo} OR ${lhs} >= ${hi})`;
  }
  if (operator === 'neq') {
    return config.optionalRelation ? Prisma.sql`${lhs} IS DISTINCT FROM ${rhs}` : Prisma.sql`${lhs} <> ${rhs}`;
  }
  return Prisma.sql`${lhs} ${Prisma.raw(COMPARISONS[operator])} ${rhs}`;
}

function rawAdvancedConditions(
  alias: string,
  filters: string,
  pagination: PaginationConfig,
  relationAliases: Record<string, string>,
): Prisma.Sql[] {
  const conditions: Prisma.Sql[] = [];
  const eqByField = new Map<string, Prisma.Sql[]>();
  for (const { field, operator, value } of resolveQueryFilters(filters, pagination)) {
    const config = pagination.advancedFilterFields?.[field];
    if (!config) continue;
    const condition = advancedCondition(rawPath(alias, config.prismaField, relationAliases), operator, value, config);
    if (!condition) continue;
    if (operator === 'eq') eqByField.set(field, [...(eqByField.get(field) ?? []), condition]);
    else conditions.push(condition);
  }
  for (const eq of eqByField.values()) conditions.push(Prisma.sql`(${Prisma.join(eq, ' OR ')})`);
  return conditions;
}

export function rawConditions(
  alias: string,
  query: PaginationQuery,
  config: PaginationConfig,
  relationAliases: Record<string, string> = {},
): Prisma.Sql[] {
  const conditions: Prisma.Sql[] = [];

  for (const [param, field] of Object.entries(config.filterFields ?? {})) {
    const value = query[param];
    if (value === undefined || value === null || value === '') continue;
    const paths = Array.isArray(field) ? field : [field];
    const matches = paths.map((path) => Prisma.sql`${rawPath(alias, path, relationAliases)}::text = ${String(value)}`);
    conditions.push(matches.length === 1 && matches[0] ? matches[0] : Prisma.sql`(${Prisma.join(matches, ' OR ')})`);
  }

  if (query.search) {
    const pattern = containsPattern(query.search);
    // ::text lets inet/cidr columns match too; numeric fields compare as text so no int overflow.
    const matches = config.searchableFields.map(
      (field) => Prisma.sql`${rawPath(alias, field, relationAliases)}::text ILIKE ${pattern} ESCAPE '\\'`,
    );
    if (/^\d+$/.test(query.search)) {
      for (const field of config.numericSearchFields ?? []) {
        matches.push(Prisma.sql`${rawPath(alias, field, relationAliases)}::text = ${query.search}`);
      }
    }
    if (matches.length > 0) conditions.push(Prisma.sql`(${Prisma.join(matches, ' OR ')})`);
  }

  if (typeof query.filters === 'string') {
    conditions.push(...rawAdvancedConditions(alias, query.filters, config, relationAliases));
  }

  return conditions;
}

function orderTerm(alias: string, term: SortTerm, relationAliases: Record<string, string>): Prisma.Sql {
  const direction = Prisma.raw(term.direction === 'desc' ? 'DESC' : 'ASC');
  return term.nullsLast
    ? Prisma.sql`${rawPath(alias, term.field, relationAliases)} ${direction} NULLS LAST`
    : Prisma.sql`${rawPath(alias, term.field, relationAliases)} ${direction}`;
}

/** `defaultLeadingTerms` sort ahead of the config's default sort, and only when the query asks for none. */
export function rawOrderBy(
  alias: string,
  query: PaginationQuery,
  config: PaginationConfig,
  defaultLeadingTerms: Prisma.Sql[] = [],
  relationAliases: Record<string, string> = {},
): Prisma.Sql {
  const requested = resolveSortTerms(query.sort ?? '', config.sortableFields ?? {});
  const terms =
    requested.length > 0
      ? requested.map((term) => orderTerm(alias, term, relationAliases))
      : [...defaultLeadingTerms, ...defaultSortTerms(config).map((term) => orderTerm(alias, term, relationAliases))];
  // Trailing id keeps LIMIT/OFFSET pages stable when the sort key ties.
  terms.push(Prisma.sql`${rawColumn(alias, 'id')} ASC`);
  return Prisma.sql`ORDER BY ${Prisma.join(terms, ', ')}`;
}

export function rawPageBounds(query: PaginationQuery, config: PaginationConfig): Prisma.Sql {
  const pageSize = resolvePageSize(query.pageSize, config.defaultPageSize);
  const offset = ((query.page ?? 1) - 1) * pageSize;
  return Prisma.sql`LIMIT ${pageSize} OFFSET ${offset}`;
}

// `scope` holds the caller's fixed predicates (tenant, soft delete); config filters and search are added here.
export async function rawPage<TRow, T>(
  client: Pick<PrismaClient, '$queryRaw'>,
  parts: {
    select: Prisma.Sql;
    from: Prisma.Sql;
    alias: string;
    scope: Prisma.Sql[];
    relationAliases?: Record<string, string>;
    defaultLeadingTerms?: Prisma.Sql[];
  },
  query: PaginationQuery,
  config: PaginationConfig,
  toItem: (row: TRow) => T,
): Promise<PaginatedResult<T>> {
  const conditions = [...parts.scope, ...rawConditions(parts.alias, query, config, parts.relationAliases)];
  const where = conditions.length > 0 ? Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')}` : Prisma.empty;
  const [rows, counts] = await Promise.all([
    client.$queryRaw<TRow[]>(
      Prisma.sql`${parts.select} ${parts.from} ${where} ${rawOrderBy(parts.alias, query, config, parts.defaultLeadingTerms ?? [], parts.relationAliases ?? {})} ${rawPageBounds(query, config)}`,
    ),
    client.$queryRaw<Array<{ count: number }>>(Prisma.sql`SELECT count(*)::int AS "count" ${parts.from} ${where}`),
  ]);
  return buildPaginatedResponse(rows.map(toItem), counts[0]?.count ?? 0, query, config.defaultPageSize);
}
