import type { Row, Table as TableType } from '@tanstack/react-table';
import type { MutableRefObject, ReactNode } from 'react';

import type { PaginationMeta } from '@repo/api-client';
import { ColumnPicker } from '@repo/ui/components/column-picker';
import { DataTable } from '@repo/ui/components/data-table';
import { FilterBuilder } from '@repo/ui/components/filter-builder';
import { Skeleton } from '@repo/ui/components/skeleton';
import { TableToolbar } from '@repo/ui/components/table-toolbar';
import { cn } from '@repo/ui/utils';
import { usePageClamp } from '../hooks/use-pagination';
import type { useServerTable } from '../hooks/use-server-table';
import { ServerPagination } from './server-pagination';

interface ServerDataTableProps<TData> {
  table: ReturnType<typeof useServerTable<TData>>;
  data: TData[];
  meta?: PaginationMeta;
  isPending?: boolean;
  isFetching?: boolean;
  emptyMessage?: string;
  searchPlaceholder?: string;
  searchLabel?: string;
  searchableFields?: string[];
  toolbar?: ReactNode;
  renderTableActions?: (table: TableType<TData>) => ReactNode;
  onRowClick?: (row: TData) => void;
  onRowSelectionChange?: (count: number) => void;
  enableRowSelection?: (row: Row<TData>) => boolean;
  tableInstanceRef?: MutableRefObject<TableType<TData> | null>;
  className?: string;
}

export function ServerDataTable<TData>({
  table,
  data,
  meta,
  isPending = false,
  isFetching = false,
  emptyMessage = 'No results.',
  searchPlaceholder = 'Search...',
  searchLabel = 'Search',
  searchableFields,
  toolbar,
  renderTableActions,
  onRowClick,
  onRowSelectionChange,
  enableRowSelection,
  tableInstanceRef,
  className,
}: ServerDataTableProps<TData>) {
  const hasFilters = table.filterFields && table.filterFields.length > 0;

  usePageClamp({ meta, isPending, setPage: table.setPage });

  return (
    <div className={cn('flex min-h-0 min-w-0 flex-col gap-4', className)}>
      <TableToolbar
        search={table.search}
        onSearchChange={table.setSearch}
        searchPlaceholder={searchPlaceholder}
        searchLabel={searchLabel}
        searchableFields={searchableFields}
        isFetching={isFetching}
      >
        {hasFilters && (
          <FilterBuilder
            fields={table.filterFields!}
            activeFilters={table.activeFilters}
            onAdd={table.addFilter}
            onRemove={table.removeFilter}
            onClear={table.clearFilters}
          />
        )}
        {toolbar}
        {table.columnOptions.length > 0 && (
          <ColumnPicker
            className="ml-auto"
            columns={table.columnOptions}
            visibleIds={table.visibleColumnIds}
            onToggle={table.setColumnVisible}
            onReset={table.resetColumns}
            isDefault={table.isDefaultColumns}
          />
        )}
      </TableToolbar>

      <div className="relative min-h-0 min-w-0 grow overflow-auto">
        {isFetching && !isPending && (
          <div className="bg-accent/10 absolute top-0 right-0 left-0 z-10 h-0.5 overflow-hidden">
            <div
              className="bg-accent/40 h-full w-1/3 animate-[shimmer_1s_ease-in-out_infinite]"
              style={{ animationName: 'shimmer' }}
            />
          </div>
        )}
        {isPending ? (
          <TableSkeleton columnCount={table.columns.length} />
        ) : (
          <DataTable
            columns={table.columns}
            data={data}
            name={table.name}
            emptyMessage={emptyMessage}
            sorting={table.sorting}
            onSortingChange={table.onSortingChange}
            columnVisibility={table.columnVisibility}
            renderTableActions={renderTableActions}
            onRowClick={onRowClick}
            activeRowId={table.panelId}
            onRowSelectionChange={onRowSelectionChange}
            enableRowSelection={enableRowSelection}
            tableInstanceRef={tableInstanceRef}
            overflow="visible"
          />
        )}
      </div>

      {meta && !isPending && (
        <div className="shrink-0">
          <ServerPagination
            meta={meta}
            onPageChange={table.setPage}
            pageSize={table.pageSize}
            onPageSizeChange={table.setPageSize}
          />
        </div>
      )}
    </div>
  );
}

function TableSkeleton({ columnCount }: { columnCount: number }) {
  const cols = Math.max(columnCount, 3);
  return (
    <div className="rounded-md border">
      <div className="border-b px-4 py-3">
        <div className="flex gap-6">
          {Array.from({ length: cols }).map((_, i) => (
            <Skeleton key={i} className="h-4 w-24" />
          ))}
        </div>
      </div>
      {Array.from({ length: 8 }).map((_, i) => (
        <div key={i} className="flex items-center gap-6 border-b px-4 py-3 last:border-b-0">
          {Array.from({ length: cols }).map((_, j) => (
            <Skeleton key={j} className="h-4 w-24" />
          ))}
        </div>
      ))}
    </div>
  );
}
