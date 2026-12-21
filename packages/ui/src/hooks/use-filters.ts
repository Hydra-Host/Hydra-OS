import { useLocation, useNavigate } from '@tanstack/react-router';
import { useCallback, useMemo } from 'react';

export type FilterOperator = 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'contains';
export type FilterFieldType = 'string' | 'number' | 'enum' | 'date';

export const OPERATORS_BY_TYPE: Record<FilterFieldType, FilterOperator[]> = {
  string: ['eq', 'neq', 'contains'],
  number: ['eq', 'neq', 'gt', 'gte', 'lt', 'lte'],
  enum: ['eq', 'neq'],
  date: ['eq', 'neq', 'gt', 'gte', 'lt', 'lte'],
};

export const OPERATOR_LABELS: Record<FilterOperator, string> = {
  eq: 'equals',
  neq: 'not equals',
  gt: 'greater than',
  gte: 'greater or equal',
  lt: 'less than',
  lte: 'less or equal',
  contains: 'contains',
};

export const OPERATOR_SYMBOLS: Record<FilterOperator, string> = {
  eq: '=',
  neq: '\u2260',
  gt: '>',
  gte: '\u2265',
  lt: '<',
  lte: '\u2264',
  contains: '~',
};

export interface FilterFieldConfig {
  field: string;
  label: string;
  type: FilterFieldType;
  options?: string[];
  /** Text shown for an option value, in the option list and on the pill; the URL keeps the value. */
  optionLabels?: Record<string, string>;
  /** Kept out of the add-filter menu; a pill a link put in the URL still renders and edits. */
  hidden?: boolean;
}

export interface ActiveFilter {
  id: string;
  field: string;
  operator: FilterOperator;
  value: string;
}

interface UseFiltersOptions {
  fields: FilterFieldConfig[];
}

function parseFiltersParam(param: string | null): ActiveFilter[] {
  if (!param) return [];
  // Identical tuples can repeat; a shared id would make one pill's remove or edit hit every copy.
  // `|` separates tuples, so it cannot occur in the base id and the suffix never collides.
  const seen = new Map<string, number>();
  return param
    .split('|')
    .map((tuple) => {
      const parts = tuple.split(':');
      if (parts.length < 3) return null;
      const [field, operator, ...rest] = parts;
      const value = rest.join(':');
      if (!field || !operator || !value) return null;
      const baseId = `${field}-${operator}-${value}`;
      const occurrence = seen.get(baseId) ?? 0;
      seen.set(baseId, occurrence + 1);
      return {
        id: occurrence === 0 ? baseId : `${baseId}|${occurrence}`,
        field,
        operator: operator as FilterOperator,
        value,
      };
    })
    .filter((f): f is ActiveFilter => f !== null);
}

function serializeFilters(filters: ActiveFilter[]): string | undefined {
  if (filters.length === 0) return undefined;
  return filters.map((f) => `${f.field}:${f.operator}:${f.value}`).join('|');
}

export function useFilters({ fields }: UseFiltersOptions) {
  void fields;
  const navigate = useNavigate();
  const location = useLocation();

  const activeFilters = useMemo(() => {
    const params = new URLSearchParams(location.searchStr);
    return parseFiltersParam(params.get('filters'));
  }, [location.searchStr]);

  // Derive from the navigation's own `prev`, not this render's activeFilters: a pill edit calls
  // removeFilter then addFilter in one handler, and a closure-based add would restore the removed pill.
  const updateUrl = useCallback(
    (update: (current: ActiveFilter[]) => ActiveFilter[]) => {
      void (navigate as (opts: any) => void)({
        search: (prev: Record<string, unknown>) => ({
          ...prev,
          filters: serializeFilters(update(parseFiltersParam(typeof prev.filters === 'string' ? prev.filters : null))),
          page: undefined,
        }),
        replace: true,
      });
    },
    [navigate],
  );

  const addFilter = useCallback(
    (field: string, operator: FilterOperator, value: string) => {
      const newFilter: ActiveFilter = {
        id: `${field}-${operator}-${value}`,
        field,
        operator,
        value,
      };
      updateUrl((current) => [...current, newFilter]);
    },
    [updateUrl],
  );

  const removeFilter = useCallback(
    (id: string) => {
      updateUrl((current) => current.filter((f) => f.id !== id));
    },
    [updateUrl],
  );

  const clearFilters = useCallback(() => {
    updateUrl(() => []);
  }, [updateUrl]);

  /** Drops every pill on `field`, then adds `field:eq:value` unless `value` is null. */
  const replaceFieldFilter = useCallback(
    (field: string, value: string | null) => {
      updateUrl((current) => {
        const rest = current.filter((f) => f.field !== field);
        return value === null ? rest : [...rest, { id: `${field}-eq-${value}`, field, operator: 'eq', value }];
      });
    },
    [updateUrl],
  );

  const filtersQueryParam = useMemo(() => serializeFilters(activeFilters), [activeFilters]);

  return {
    activeFilters,
    addFilter,
    removeFilter,
    clearFilters,
    replaceFieldFilter,
    filtersQueryParam,
  };
}
