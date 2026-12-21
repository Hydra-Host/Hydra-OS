import { NONE_FILTER_VALUE, pillValues } from '@repo/utils';
import { AsyncLocalStorage } from 'node:async_hooks';

export type AdvancedFilterFieldType = 'string' | 'number' | 'enum' | 'date' | 'absent' | 'boolean';

// Reads a `Yes`/`No` pill: `boolean` matches the column against it, `absent` asks whether the
// to-one relation at `prismaField` is missing.
export function yesNoWanted(operator: string, rawValue: string): boolean | null {
  if (operator !== 'eq' && operator !== 'neq') return null;
  const yes = rawValue.toLowerCase() === 'yes';
  return operator === 'eq' ? yes : !yes;
}

export interface AdvancedFilterFieldConfig {
  prismaField: string;
  type: AdvancedFilterFieldType;
  allowedValues?: string[];
  valueMultiplier?: number;
  // To-one relation whose absence counts as null for `neq`: compiles `neq` as
  // NOT EXISTS so missing rows are kept. Ignored for to-many (`.some`/`.every`/`.none`).
  optionalRelation?: boolean;
  /** The related row must also match this, so a pill never matches a soft deleted one: the row inside the `some` of
   * a `rel.some.*` path, else the row of the path's first to-one relation (soft-deleted rows count as missing). */
  relationLiveWhere?: Record<string, unknown>;
  /** `__none__` with eq or neq selects rows where the field is null or empty. */
  allowNone?: boolean;
  /** Nullable column: `neq` also keeps rows where it is null, which SQL `<>`/`NOT ILIKE` would drop. */
  nullable?: boolean;
}

export interface PaginationConfig {
  searchableFields: string[];
  numericSearchFields?: string[];
  /** A single path matches exactly; a list of paths matches when any of them does (either-side foreign keys). */
  filterFields?: Record<string, string | string[]>;
  sortableFields?: Record<string, string | { field: string; nullsLast: boolean }>;
  /** The paginator appends `{ id: 'asc' }` unless a term already has a top-level `id`, so the model needs a unique `id` scalar. */
  defaultSort?: Array<{ field: string; direction: 'asc' | 'desc' }>;
  defaultPageSize?: number;
  advancedFilterFields?: Record<string, AdvancedFilterFieldConfig>;
  /** `filters` fields the caller applies itself: checked with the others, never compiled into the where. */
  callerFilterFields?: Readonly<Record<string, ListFilterFieldSpec>>;
  /** String eq/neq match the value literally: `%`, `_` and `\` are not ILIKE wildcards. */
  literalStringFilters?: boolean;
}

export type ModelFieldPaths<TModel, TRelations extends Record<string, unknown> = Record<never, never>> =
  | (keyof TModel & string)
  | {
      [K in keyof TRelations & string]: `${K}.${keyof TRelations[K] & string}`;
    }[keyof TRelations & string]
  | {
      [K in keyof TRelations & string]: `${K}._count`;
    }[keyof TRelations & string];

export function createPaginationConfig<TField extends string>(config: {
  searchableFields: NoInfer<TField>[];
  numericSearchFields?: NoInfer<TField>[];
  filterFields?: Record<string, NoInfer<TField> | NoInfer<TField>[]>;
  sortableFields: Record<string, NoInfer<TField> | { field: NoInfer<TField>; nullsLast: boolean }>;
  defaultSort: Array<{ field: string; direction: 'asc' | 'desc' }>;
  defaultPageSize?: number;
  advancedFilterFields?: Record<string, AdvancedFilterFieldConfig>;
  callerFilterFields?: Readonly<Record<string, ListFilterFieldSpec>>;
  literalStringFilters?: boolean;
}): PaginationConfig {
  // A config can set a spread-in pill to undefined to drop it (the baremetal list drops `status`).
  for (const fieldConfig of Object.values<AdvancedFilterFieldConfig | undefined>(config.advancedFilterFields ?? {})) {
    if (fieldConfig?.relationLiveWhere !== undefined) liveRelationPath(fieldConfig);
  }
  return config;
}

export interface PaginationQuery {
  page?: number;
  pageSize?: number;
  sort?: string;
  search?: string;
  [key: string]: unknown;
}

export interface PaginatedResult<T> {
  data: T[];
  meta: {
    page: number;
    pageSize: number;
    totalItems: number;
    totalPages: number;
  };
}

function nestPath(fieldPath: string, leaf: unknown): Record<string, unknown> {
  const [head, ...rest] = fieldPath.split('.');
  if (head === undefined || head === '') return {};
  if (rest.length === 0) return { [head]: leaf };
  return { [head]: nestPath(rest.join('.'), leaf) };
}

function buildNestedOrderBy(fieldPath: string, direction: 'asc' | 'desc', nullsLast = false): Record<string, unknown> {
  const sortValue: unknown = nullsLast ? { sort: direction, nulls: 'last' } : direction;
  return nestPath(fieldPath, sortValue);
}

function buildNestedWhere(fieldPath: string, condition: unknown): Record<string, unknown> {
  return nestPath(fieldPath, condition);
}

function pinSome(
  where: Record<string, unknown>,
  path: string[],
  pinned: Record<string, unknown>,
): Record<string, unknown> {
  const alternatives = where.OR;
  if (Array.isArray(alternatives)) {
    return { ...where, OR: alternatives.map((alt: Record<string, unknown>) => pinSome(alt, path, pinned)) };
  }
  const [head, ...rest] = path;
  if (head === undefined) return where.some === undefined ? where : { ...where, some: { AND: [pinned, where.some] } };
  const inner = where[head];
  if (inner === null || typeof inner !== 'object') return where;
  return { ...where, [head]: pinSome(inner as Record<string, unknown>, rest, pinned) };
}

// The path in front of a `rel.some.*` field's `some` segment, or null for a to-one path; `every`/`none` throw.
function liveRelationPath(fieldConfig: AdvancedFilterFieldConfig): string[] | null {
  const segments = fieldConfig.prismaField.split('.');
  const at = segments.indexOf('some');
  if (at > 0) return segments.slice(0, at);
  if (segments.some((segment) => segment === 'some' || segment === 'every' || segment === 'none')) {
    throw new Error(`relationLiveWhere on "${fieldConfig.prismaField}" needs a rel.some.* or a to-one path`);
  }
  return null;
}

/** The live pin of a to-one path: the row of its first relation must match `relationLiveWhere`. */
function liveToOne(fieldConfig: AdvancedFilterFieldConfig, liveWhere: Record<string, unknown>) {
  return { [fieldConfig.prismaField.split('.')[0]!]: { is: liveWhere } };
}

function pinLive(fieldConfig: AdvancedFilterFieldConfig, condition: Record<string, unknown>): Record<string, unknown> {
  const liveWhere = fieldConfig.relationLiveWhere;
  if (liveWhere === undefined) return condition;
  const somePath = liveRelationPath(fieldConfig);
  return somePath === null
    ? { AND: [condition, liveToOne(fieldConfig, liveWhere)] }
    : pinSome(condition, somePath, liveWhere);
}

function resolveSortableField(entry: string | { field: string; nullsLast: boolean }): {
  prismaField: string;
  nullsLast: boolean;
} {
  if (typeof entry === 'string') return { prismaField: entry, nullsLast: false };
  return { prismaField: entry.field, nullsLast: entry.nullsLast };
}

export interface SortTerm {
  field: string;
  direction: 'asc' | 'desc';
  nullsLast: boolean;
}

export function resolveSortTerms(
  sort: string,
  sortableFields: Record<string, string | { field: string; nullsLast: boolean }>,
): SortTerm[] {
  const terms: SortTerm[] = [];
  for (const pair of sort.split(',')) {
    const [field, dir] = pair.trim().split(':');
    const entry =
      field && Object.prototype.hasOwnProperty.call(sortableFields, field) ? sortableFields[field] : undefined;
    if (!entry) continue;
    const { prismaField, nullsLast } = resolveSortableField(entry);
    terms.push({ field: prismaField, direction: dir === 'desc' ? 'desc' : 'asc', nullsLast });
  }
  return terms;
}

export function defaultSortTerms(config: Pick<PaginationConfig, 'sortableFields' | 'defaultSort'>): SortTerm[] {
  const sortableFields = config.sortableFields ?? {};
  return (config.defaultSort ?? []).map(({ field, direction }) => {
    const entry = sortableFields[field];
    const { prismaField, nullsLast } = entry ? resolveSortableField(entry) : { prismaField: field, nullsLast: false };
    return { field: prismaField, direction, nullsLast };
  });
}

function parseSortString(
  sort: string,
  sortableFields: Record<string, string | { field: string; nullsLast: boolean }>,
): { orderBy: Record<string, unknown>[]; usedFields: Set<string> } {
  const orderBy: Record<string, unknown>[] = [];
  const usedFields = new Set<string>();
  for (const term of resolveSortTerms(sort, sortableFields)) {
    orderBy.push(buildNestedOrderBy(term.field, term.direction, term.nullsLast));
    usedFields.add(term.field);
  }
  return { orderBy, usedFields };
}

const FILTER_OPERATORS = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains'] as const;
export type FilterOperator = (typeof FILTER_OPERATORS)[number];
export const VALID_OPERATORS = new Set<string>(FILTER_OPERATORS);

function isFilterOperator(operator: string): operator is FilterOperator {
  return VALID_OPERATORS.has(operator);
}

export function resolvePageSize(requested: number | undefined, fallback?: number): number {
  const candidate = requested ?? fallback ?? 20;
  return candidate > 0 ? candidate : (fallback ?? 20);
}

export function parseFiltersString(
  filtersStr: string,
): Array<{ field: string; operator: FilterOperator; value: string }> {
  return filtersStr
    .split('|')
    .map((tuple) => {
      const parts = tuple.split(':');
      if (parts.length < 3) return null;
      const [field, operator, ...rest] = parts;
      const value = rest.join(':');
      if (!field || !operator || !value || !isFilterOperator(operator)) return null;
      return { field, operator, value };
    })
    .filter((t) => t !== null);
}

/** The enum `options` the `filters` pills keep for one field; undefined when no pill names it. */
export function queryPillValues<T extends string>(
  filters: string | undefined,
  field: string,
  options: readonly T[],
): T[] | undefined {
  return pillValues(parseFiltersString(filters ?? ''), field, options);
}

/** An enum pill a list applies itself: `fields` validates it and `values` reads it, from one name and option set. */
export function enumPill<F extends string, T extends string>(field: F, options: readonly T[]) {
  const spec: ListFilterFieldSpec = { type: 'enum', allowedValues: options };
  return {
    fields: { [field]: spec } as Record<F, ListFilterFieldSpec>,
    values: (filters: string | undefined) => queryPillValues(filters, field, options),
  };
}

export interface ListFilterFieldSpec {
  type: AdvancedFilterFieldConfig['type'];
  allowedValues?: readonly string[];
  allowNone?: boolean;
  integer?: boolean;
}

export const OPERATORS_BY_FILTER_TYPE: Record<ListFilterFieldSpec['type'], readonly FilterOperator[]> = {
  string: ['eq', 'neq', 'contains'],
  number: ['eq', 'neq', 'gt', 'gte', 'lt', 'lte'],
  enum: ['eq', 'neq'],
  date: ['eq', 'neq', 'gt', 'gte', 'lt', 'lte'],
  absent: ['eq', 'neq'],
  boolean: ['eq', 'neq'],
};

function invalidFilterValue(value: string, spec: ListFilterFieldSpec): string | undefined {
  if (spec.type === 'number') {
    const n = Number(value);
    if (value.trim() === '' || !Number.isFinite(n)) return 'expected a number';
    return spec.integer && !Number.isInteger(n) ? 'expected an integer' : undefined;
  }
  if (spec.type === 'date') return Number.isNaN(new Date(value).getTime()) ? 'expected a date' : undefined;
  if (spec.type === 'absent' || spec.type === 'boolean')
    return /^(yes|no)$/i.test(value) ? undefined : 'expected Yes or No';
  return spec.allowedValues && !spec.allowedValues.includes(value)
    ? `allowed: ${spec.allowedValues.join(', ')}`
    : undefined;
}

/** Checks a `filters` string against `fields`; each bad tuple yields one issue naming its field, operator or value. */
export function parseListFilters(
  filters: string,
  fields: Readonly<Record<string, ListFilterFieldSpec>>,
): { filters: Array<{ field: string; operator: FilterOperator; value: string }>; issues: string[] } {
  const parsed: Array<{ field: string; operator: FilterOperator; value: string }> = [];
  const issues: string[] = [];
  if (filters === '') return { filters: parsed, issues };
  const listed = Object.keys(fields).join(', ') || 'none';
  for (const tuple of filters.split('|')) {
    const [field, operator, ...rest] = tuple.split(':');
    const value = rest.join(':');
    const spec = field && Object.prototype.hasOwnProperty.call(fields, field) ? fields[field] : undefined;
    const operators = spec ? OPERATORS_BY_FILTER_TYPE[spec.type] : [];
    if (!field || !operator || !value) {
      issues.push(`Malformed filter "${tuple}"; expected field:op:value`);
    } else if (!spec) {
      issues.push(`Unknown filter field "${field}"; filterable fields: ${listed}`);
    } else if (!isFilterOperator(operator)) {
      issues.push(`Unknown filter operator "${operator}" on "${field}"`);
    } else if (!operators.includes(operator)) {
      issues.push(`Operator "${operator}" is not supported on "${field}"; use ${operators.join(', ')}`);
    } else if (spec.allowNone && value === NONE_FILTER_VALUE) {
      if (operator === 'eq' || operator === 'neq') parsed.push({ field, operator, value });
      else
        issues.push(`Operator "${operator}" is not supported with ${NONE_FILTER_VALUE} on "${field}"; use eq or neq`);
    } else {
      const problem = invalidFilterValue(value, spec);
      if (problem) issues.push(`Invalid value "${value}" for "${field}"; ${problem}`);
      else parsed.push({ field, operator, value });
    }
  }
  return { filters: parsed, issues };
}

export type ListFilterRejection = (issues: string[]) => never;

const listFilterRejection = new AsyncLocalStorage<ListFilterRejection>();

// Scoped to `run`, not the process: hub lists document a silent drop, while an admin request promises a 400.
export function withListFilterRejection<T>(reject: ListFilterRejection, run: () => T): T {
  return listFilterRejection.run(reject, run);
}

/** The `filters` tuples a list applies: a bad tuple is dropped, or refused inside `withListFilterRejection`. */
export function resolveQueryFilters(
  filters: unknown,
  config: Pick<PaginationConfig, 'advancedFilterFields' | 'callerFilterFields'>,
): Array<{ field: string; operator: FilterOperator; value: string }> {
  if (typeof filters !== 'string' || filters === '') return [];
  const fields = config.advancedFilterFields;
  const reject = listFilterRejection.getStore();
  if (reject) {
    const { filters: parsed, issues } = parseListFilters(filters, { ...config.callerFilterFields, ...fields });
    if (issues.length > 0) reject(issues);
    return parsed.filter(({ field }) => fields !== undefined && Object.prototype.hasOwnProperty.call(fields, field));
  }
  if (!fields) return [];
  return parseFiltersString(filters).filter(({ field, operator, value }) => {
    // `constructor` or `__proto__` would otherwise read Object.prototype and throw a 500 below.
    const fieldConfig = Object.prototype.hasOwnProperty.call(fields, field) ? fields[field] : undefined;
    if (!fieldConfig) return false;
    // A tuple Prisma would reject (`contains` on a native enum, an out-of-enum `neq`) is dropped instead of a 500.
    if (!OPERATORS_BY_FILTER_TYPE[fieldConfig.type].includes(operator)) return false;
    return !(
      fieldConfig.allowedValues &&
      !isNoneSelector(fieldConfig, operator, value) &&
      !fieldConfig.allowedValues.includes(value)
    );
  });
}

// Prisma passes contains/equals values to ILIKE unescaped, so % _ \ are escaped to match literally.
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

// Both operators sit inside the field's relation, so a row without the related record is in neither.
// Only a text column can be unset-as-empty-string; Prisma rejects `''` against an enum or number.
function noneCondition(
  operator: string,
  fieldPath: string,
  fieldType: AdvancedFilterFieldType,
): Record<string, unknown> {
  const dot = fieldPath.lastIndexOf('.');
  const leaf = fieldPath.slice(dot + 1);
  const unset = fieldType === 'string' ? { OR: [{ [leaf]: null }, { [leaf]: '' }] } : { [leaf]: null };
  const condition = operator === 'eq' ? unset : { NOT: unset };
  return dot === -1 ? condition : buildNestedWhere(fieldPath.slice(0, dot), condition);
}

export function isNoneSelector(fieldConfig: AdvancedFilterFieldConfig, operator: string, value: string): boolean {
  return fieldConfig.allowNone === true && value === NONE_FILTER_VALUE && (operator === 'eq' || operator === 'neq');
}

function buildOperatorCondition(
  operator: string,
  rawValue: string,
  fieldType: AdvancedFilterFieldType,
  fieldPath: string,
  valueMultiplier?: number,
  literal = false,
): Record<string, unknown> | null {
  if (fieldType === 'absent' || fieldType === 'boolean') {
    const wanted = yesNoWanted(operator, rawValue);
    if (wanted === null) return null;
    if (fieldType === 'boolean') return buildNestedWhere(fieldPath, wanted);
    return buildNestedWhere(fieldPath, wanted ? { is: null } : { isNot: null });
  }
  let value: unknown = rawValue;
  let numericValue: number | undefined;
  if (fieldType === 'number') {
    numericValue = Number(rawValue);
    if (Number.isNaN(numericValue)) return null;
    if (valueMultiplier !== undefined) numericValue *= valueMultiplier;
    value = numericValue;
  } else if (fieldType === 'date') {
    const d = new Date(rawValue);
    if (Number.isNaN(d.getTime())) return null;
    value = d;
  }

  const caseInsensitive = fieldType === 'string';
  const equalsValue = caseInsensitive && literal ? escapeLikePattern(rawValue) : value;

  if (numericValue !== undefined && valueMultiplier !== undefined && (operator === 'eq' || operator === 'neq')) {
    const halfBucket = valueMultiplier / 2;
    const lo = numericValue - halfBucket;
    const hi = numericValue + halfBucket;
    if (operator === 'eq') return buildNestedWhere(fieldPath, { gte: lo, lt: hi });
    return { OR: [buildNestedWhere(fieldPath, { lt: lo }), buildNestedWhere(fieldPath, { gte: hi })] };
  }

  switch (operator) {
    case 'eq':
      return buildNestedWhere(fieldPath, caseInsensitive ? { equals: equalsValue, mode: 'insensitive' } : value);
    case 'neq':
      return buildNestedWhere(fieldPath, caseInsensitive ? { not: equalsValue, mode: 'insensitive' } : { not: value });
    case 'gt':
      return buildNestedWhere(fieldPath, { gt: value });
    case 'gte':
      return buildNestedWhere(fieldPath, { gte: value });
    case 'lt':
      return buildNestedWhere(fieldPath, { lt: value });
    case 'lte':
      return buildNestedWhere(fieldPath, { lte: value });
    case 'contains':
      return buildNestedWhere(fieldPath, { contains: escapeLikePattern(rawValue), mode: 'insensitive' });
    default:
      return null;
  }
}

function buildPaginationArgs(
  query: PaginationQuery,
  config: PaginationConfig,
): {
  where: Record<string, unknown>;
  orderBy: Record<string, unknown>[];
  skip: number;
  take: number;
} {
  const page = query.page ?? 1;
  const pageSize = resolvePageSize(query.pageSize, config.defaultPageSize);
  const sortableFields = config.sortableFields ?? {};
  const defaultSort = defaultSortTerms(config);
  const toOrderBy = (term: SortTerm) => buildNestedOrderBy(term.field, term.direction, term.nullsLast);

  let orderBy: Record<string, unknown>[];
  if (query.sort) {
    const parsed = parseSortString(query.sort, sortableFields);
    orderBy = parsed.orderBy;
    if (orderBy.length === 0) {
      orderBy = defaultSort.map(toOrderBy);
    } else {
      // Non-unique user sort isn't a total order — offset pagination could skip/dup rows across pages; append uncovered default tie-breakers.
      for (const term of defaultSort) {
        if (!parsed.usedFields.has(term.field)) {
          orderBy.push(toOrderBy(term));
        }
      }
    }
  } else {
    orderBy = defaultSort.map(toOrderBy);
  }

  // Without a unique last key the order among tied rows is unspecified, so offset pages can skip or repeat them.
  if (!orderBy.some((entry) => Object.prototype.hasOwnProperty.call(entry, 'id'))) {
    orderBy.push({ id: 'asc' });
  }

  const whereConditions: Record<string, unknown>[] = [];

  if (query.search) {
    const searchConditions: Record<string, unknown>[] = [];

    if (config.searchableFields.length > 0) {
      const searchPattern = escapeLikePattern(query.search);
      for (const field of config.searchableFields) {
        searchConditions.push(buildNestedWhere(field, { contains: searchPattern, mode: 'insensitive' }));
      }
    }

    const numericValue = Number(query.search);
    if (config.numericSearchFields?.length && !Number.isNaN(numericValue)) {
      for (const field of config.numericSearchFields) {
        searchConditions.push(buildNestedWhere(field, numericValue));
      }
    }

    if (searchConditions.length > 0) {
      whereConditions.push({ OR: searchConditions });
    }
  }

  for (const [paramName, prismaField] of Object.entries(config.filterFields ?? {})) {
    const value = query[paramName];
    if (value !== undefined && value !== null && value !== '') {
      whereConditions.push(
        Array.isArray(prismaField)
          ? { OR: prismaField.map((path) => buildNestedWhere(path, value)) }
          : buildNestedWhere(prismaField, value),
      );
    }
  }

  const parsedFilters = resolveQueryFilters(query.filters, config);
  if (parsedFilters.length > 0 && config.advancedFilterFields) {
    const eqByField = new Map<string, string[]>();
    const otherFilters: Array<{ field: string; operator: string; value: string }> = [];

    for (const filter of parsedFilters) {
      if (filter.operator === 'eq') {
        const existing = eqByField.get(filter.field) ?? [];
        existing.push(filter.value);
        eqByField.set(filter.field, existing);
      } else {
        otherFilters.push(filter);
      }
    }

    const literal = config.literalStringFilters === true;
    const baseCondition = (fieldConfig: AdvancedFilterFieldConfig, operator: string, value: string) =>
      isNoneSelector(fieldConfig, operator, value)
        ? noneCondition(operator, fieldConfig.prismaField, fieldConfig.type)
        : buildOperatorCondition(
            operator,
            value,
            fieldConfig.type,
            fieldConfig.prismaField,
            fieldConfig.valueMultiplier,
            literal,
          );
    const conditionFor = (fieldConfig: AdvancedFilterFieldConfig, operator: string, value: string) => {
      const liveWhere = fieldConfig.relationLiveWhere;
      if (liveWhere !== undefined && fieldConfig.type === 'absent') {
        const live = liveToOne(fieldConfig, liveWhere);
        const wanted = yesNoWanted(operator, value);
        return wanted === null ? null : wanted ? { NOT: live } : live;
      }
      const condition = baseCondition(fieldConfig, operator, value);
      return condition === null ? null : pinLive(fieldConfig, condition);
    };

    for (const [field, values] of eqByField) {
      const fieldConfig = config.advancedFilterFields[field]!;
      const first = values[0];
      if (values.length === 1 && first !== undefined) {
        const condition = conditionFor(fieldConfig, 'eq', first);
        if (condition !== null) whereConditions.push(condition);
      } else {
        const orConditions = values
          .map((v) => conditionFor(fieldConfig, 'eq', v))
          .filter((c): c is Record<string, unknown> => c !== null);
        if (orConditions.length > 0) whereConditions.push({ OR: orConditions });
      }
    }

    for (const { field, operator, value } of otherFilters) {
      const fieldConfig = config.advancedFilterFields[field]!;
      // Optional to-one `neq`: negate the positive match (NOT EXISTS) so a missing
      // row is kept. Skip to-many (`some`/`every`/`none`): `NOT some(eq)` ≠ `some(neq)`.
      if (
        operator === 'neq' &&
        fieldConfig.optionalRelation &&
        !isNoneSelector(fieldConfig, operator, value) &&
        !/\.(some|every|none)(\.|$)/.test(fieldConfig.prismaField)
      ) {
        const positive = conditionFor(fieldConfig, 'eq', value);
        if (positive === null) continue;
        whereConditions.push({ NOT: positive });
        continue;
      }
      const condition = conditionFor(fieldConfig, operator, value);
      if (condition === null) continue;
      whereConditions.push(
        operator === 'neq' && fieldConfig.nullable && !isNoneSelector(fieldConfig, operator, value)
          ? { OR: [condition, pinLive(fieldConfig, buildNestedWhere(fieldConfig.prismaField, null))] }
          : condition,
      );
    }
  }

  const where: Record<string, unknown> = whereConditions.length > 0 ? { AND: whereConditions } : {};

  return {
    where,
    orderBy,
    skip: (page - 1) * pageSize,
    take: pageSize,
  };
}

export function buildPaginatedResponse<T>(
  data: T[],
  totalItems: number,
  query: PaginationQuery,
  defaultPageSize?: number,
): PaginatedResult<T> {
  const page = query.page ?? 1;
  const pageSize = resolvePageSize(query.pageSize, defaultPageSize);

  return {
    data,
    meta: {
      page,
      pageSize,
      totalItems,
      totalPages: Math.ceil(totalItems / pageSize),
    },
  };
}

function deepMergeWhere(base: Record<string, unknown>, pagination: Record<string, unknown>): Record<string, unknown> {
  const result = { ...base };

  const andConditions: unknown[] = [];

  if (result.AND) {
    if (Array.isArray(result.AND)) {
      andConditions.push(...result.AND);
    } else {
      andConditions.push(result.AND);
    }
    delete result.AND;
  }

  if (pagination.AND) {
    if (Array.isArray(pagination.AND)) {
      andConditions.push(...pagination.AND);
    } else {
      andConditions.push(pagination.AND);
    }
  }

  for (const [key, value] of Object.entries(pagination)) {
    if (key !== 'AND') {
      result[key] = value;
    }
  }

  if (andConditions.length > 0) {
    result.AND = andConditions;
  }

  return result;
}

export async function paginateQuery<T>(
  delegate: {
    findMany(args?: Record<string, unknown>): Promise<unknown[]>;
    count(args?: Record<string, unknown>): Promise<number>;
  },
  query: PaginationQuery,
  config: PaginationConfig,
  baseFindManyArgs?: { where?: Record<string, unknown>; [key: string]: unknown },
): Promise<PaginatedResult<T>> {
  const { where: paginationWhere, orderBy, skip, take } = buildPaginationArgs(query, config);

  const mergedWhere = deepMergeWhere(baseFindManyArgs?.where ?? {}, paginationWhere);

  const findManyArgs = {
    ...baseFindManyArgs,
    where: mergedWhere,
    orderBy,
    skip,
    take,
  };

  const countArgs = { where: mergedWhere };

  const [rows, totalItems] = await Promise.all([delegate.findMany(findManyArgs), delegate.count(countArgs)]);

  return buildPaginatedResponse(rows as T[], totalItems, query, config.defaultPageSize);
}
