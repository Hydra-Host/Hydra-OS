import { useLocation } from '@tanstack/react-router';
import { useMemo, useState, type ReactNode } from 'react';

import type { FilterFieldConfig } from '@repo/ui/hooks/use-filters';
import { useFilters } from '@repo/ui/hooks/use-filters';
import { useResponsiveColumns } from '@repo/ui/hooks/use-responsive-columns';
import type { ColumnDef, HeaderContext, Row, RowData } from '@tanstack/react-table';
import { useGlobalZoneFilter } from '../components/global-zone';
import {
  buildTableVisibility,
  defaultVisibleIds,
  getColumnId,
  parseColumnsParam,
  pickableColumns,
  serializeColumnsParam,
} from './column-selection';
import { usePagination } from './use-pagination';
import { useUrlPanel } from './use-url-panel';

declare module '@tanstack/table-core' {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- type parameter name must match ColumnDefBase
  interface ColumnDefBase<TData extends RowData, TValue = unknown> {
    // Rendered from the anchor column while this column is hidden. `footer` shares one row.
    inlineCell?: (ctx: { row: Row<TData> }) => ReactNode;
    inlineGroup?: 'footer';
  }
}

type Breakpoint = 'mobile' | 'tablet' | 'desktop';

export type ServerColumnDef<TData, TValue = unknown> = ColumnDef<TData, TValue> & {
  sortField?: string;
  breakpoint?: Breakpoint;
  noTruncate?: boolean;
  defaultHidden?: boolean;
};

interface UseServerTableOptions<TData> {
  name: string;
  columns: ServerColumnDef<TData>[];
  defaultPageSize?: number;
  filterFields?: FilterFieldConfig[];
}

function getStorageKey(name: string) {
  return `table-prefs:${name}`;
}

function readExpandedFromStorage(name: string): boolean {
  try {
    const raw = localStorage.getItem(getStorageKey(name));
    if (raw !== null) return JSON.parse(raw) === true;
  } catch {
    return false;
  }
  return false;
}

export function useServerTable<TData>({ name, columns, defaultPageSize, filterFields }: UseServerTableOptions<TData>) {
  const [columnsExpanded, setColumnsExpanded] = useState(() => readExpandedFromStorage(name));

  const { sortFieldMap, breakpointConfig } = useMemo(() => {
    const sfm: Record<string, string> = {};
    const bpc: Record<string, Breakpoint> = {};
    for (const col of columns) {
      const id = getColumnId(col);
      if (!id) continue;
      if (col.sortField) sfm[id] = col.sortField;
      if (col.breakpoint) bpc[id] = col.breakpoint;
    }
    return { sortFieldMap: sfm, breakpointConfig: bpc };
  }, [columns]);

  const hasBreakpointColumns = Object.keys(breakpointConfig).length > 0;

  const pagination = usePagination({ defaultPageSize, sortFieldMap });
  const responsiveVisibility = useResponsiveColumns(breakpointConfig, columnsExpanded);
  const filters = useFilters({ fields: filterFields ?? [] });
  useGlobalZoneFilter(filterFields, filters.activeFilters, filters.replaceFieldFilter);

  const allColumnOptions = useMemo(() => pickableColumns(columns), [columns]);
  const defaultColumnIds = useMemo(() => defaultVisibleIds(columns), [columns]);
  const pickableIds = useMemo(() => allColumnOptions.map((col) => col.id), [allColumnOptions]);
  const columnOptions = useMemo(
    () => allColumnOptions.filter((col) => responsiveVisibility[col.id] ?? true),
    [allColumnOptions, responsiveVisibility],
  );
  const search: Record<string, unknown> = useLocation().search;
  const visibleColumnIds = useMemo(
    () => parseColumnsParam(search.columns, pickableIds) ?? defaultColumnIds,
    [search.columns, pickableIds, defaultColumnIds],
  );
  const columnVisibility = useMemo(
    () => buildTableVisibility(pickableIds, visibleColumnIds, responsiveVisibility),
    [pickableIds, visibleColumnIds, responsiveVisibility],
  );

  const setColumnVisible = (id: string, visible: boolean) => {
    const next = visible ? [...visibleColumnIds, id] : visibleColumnIds.filter((colId) => colId !== id);
    pagination.updateSearch((prev) => ({ ...prev, columns: serializeColumnsParam(next, defaultColumnIds) }));
  };

  const resetColumns = () => {
    pagination.updateSearch((prev) => ({ ...prev, columns: undefined }));
  };

  const panel = useUrlPanel();

  const processedColumns = useMemo(() => {
    return columns.map((col) => {
      const { sortField, breakpoint, defaultHidden, ...colDef } = col;
      void breakpoint;
      void defaultHidden;

      if (sortField && typeof colDef.header === 'string') {
        const label = colDef.header;
        return {
          ...colDef,
          header: ({ column }: HeaderContext<TData, unknown>) => {
            const sorted = column.getIsSorted();
            return (
              <button
                type="button"
                className="hover:text-text-primary inline-flex cursor-pointer items-center gap-1 uppercase"
                onClick={() => column.toggleSorting(sorted === 'asc')}
              >
                <span>{label}</span>
                <span className="text-xs">{sorted === 'asc' ? '↑' : sorted === 'desc' ? '↓' : '↕'}</span>
              </button>
            );
          },
        };
      }

      return colDef;
    }) as ColumnDef<TData>[];
  }, [columns]);

  const query = filterFields ? { ...pagination.query, filters: filters.filtersQueryParam } : pagination.query;

  return {
    name,
    columns: processedColumns,
    columnVisibility,
    columnOptions,
    visibleColumnIds,
    setColumnVisible,
    resetColumns,
    isDefaultColumns: serializeColumnsParam(visibleColumnIds, defaultColumnIds) === undefined,
    sorting: pagination.sorting,
    onSortingChange: pagination.onSortingChange,
    search: pagination.search,
    setSearch: pagination.setSearch,
    page: pagination.page,
    setPage: pagination.setPage,
    pageSize: pagination.pageSize,
    setPageSize: pagination.setPageSize,
    query,
    updateSearch: pagination.updateSearch,
    ...panel,
    activeFilters: filters.activeFilters,
    addFilter: filters.addFilter,
    removeFilter: filters.removeFilter,
    clearFilters: filters.clearFilters,
    filterFields,
    columnsExpanded,
    toggleColumnsExpanded: () =>
      setColumnsExpanded((prev) => {
        const next = !prev;
        try {
          localStorage.setItem(getStorageKey(name), JSON.stringify(next));
        } catch (error) {
          console.info('Failed to persist table preferences', error);
        }
        return next;
      }),
    hasBreakpointColumns,
  };
}
