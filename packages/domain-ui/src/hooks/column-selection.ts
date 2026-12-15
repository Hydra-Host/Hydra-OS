import type { VisibilityState } from '@tanstack/react-table';

import type { ColumnPickerOption } from '@repo/ui/components/column-picker';
import type { ServerColumnDef } from './use-server-table';

export function getColumnId<T>(col: ServerColumnDef<T>): string | undefined {
  if ('id' in col && col.id) return col.id;
  if ('accessorKey' in col && typeof col.accessorKey === 'string') return col.accessorKey;
  return undefined;
}

export function pickableColumns<T>(columns: ServerColumnDef<T>[]): ColumnPickerOption[] {
  const options: ColumnPickerOption[] = [];
  for (const col of columns) {
    const id = getColumnId(col);
    if (!id || col.enableHiding === false) continue;
    const label = typeof col.header === 'string' && col.header.trim().length > 0 ? col.header : id;
    options.push({ id, label });
  }
  return options;
}

export function defaultVisibleIds<T>(columns: ServerColumnDef<T>[]): string[] {
  return pickableColumns(columns.filter((col) => !col.defaultHidden)).map((col) => col.id);
}

// Only-unknown ids (renamed columns, stale links) fall back to the defaults instead of an empty grid.
export function parseColumnsParam(raw: unknown, knownIds: string[]): string[] | undefined {
  if (typeof raw !== 'string' || raw === '') return undefined;
  const known = raw.split(',').filter((id) => knownIds.includes(id));
  return known.length > 0 ? known : undefined;
}

// An empty selection falls back to the defaults: `?columns=` would otherwise reload as a blank grid.
export function serializeColumnsParam(visibleIds: string[], defaults: string[]): string | undefined {
  if (visibleIds.length === 0) return undefined;
  const sameSet = visibleIds.length === defaults.length && defaults.every((id) => visibleIds.includes(id));
  return sameSet ? undefined : visibleIds.join(',');
}

export function buildColumnVisibility(
  allIds: string[],
  visibleIds: string[],
  responsive: VisibilityState,
): VisibilityState {
  const visibility: VisibilityState = {};
  for (const id of allIds) {
    visibility[id] = visibleIds.includes(id) && (responsive[id] ?? true);
  }
  return visibility;
}

// Responsive keys hide non-pickable breakpoint columns; the pickable map wins so a URL selection cannot reveal a responsive-hidden column.
export function buildTableVisibility(
  pickableIds: string[],
  visibleIds: string[],
  responsive: VisibilityState,
): VisibilityState {
  return {
    ...responsive,
    ...buildColumnVisibility(pickableIds, visibleIds, responsive),
  };
}
