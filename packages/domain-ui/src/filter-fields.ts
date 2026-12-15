import type { FilterFieldConfig } from '@repo/ui/hooks/use-filters';
import { uniqueNames } from '@repo/utils';
import { useMemo } from 'react';
import { z } from 'zod';

/** Query for the catalog behind a name pill; one page covers the zones, racks and groups it picks from. */
export const FILTER_OPTION_QUERY = { query: { pageSize: 100 } };

/** `enabled: false` skips the catalog fetch for a pill the table hides. */
export interface CatalogFilterOptions {
  enabled?: boolean;
}

const NamedRowsSchema = z.array(z.object({ name: z.string() }));
const CatalogBodySchema = z.union([NamedRowsSchema, z.object({ data: NamedRowsSchema }).transform(({ data }) => data)]);

export type UpdateSearch = (updater: (prev: Record<string, unknown>) => Record<string, unknown>) => void;

/** A non-empty string search param, or undefined. */
export const searchText = (value: unknown) => (typeof value === 'string' && value ? value : undefined);

export const YES_NO_OPTIONS = ['Yes', 'No'];

export function enumFilter(field: string, label: string, options: readonly string[]): FilterFieldConfig {
  return { field, label, type: 'enum', options: [...options] };
}

/** A small catalog matched by name, the way the devices page filters by zone and rack. */
export function nameFilter(
  field: string,
  label: string,
  rows: Array<{ name?: string }> | undefined,
): FilterFieldConfig {
  return enumFilter(field, label, uniqueNames(rows));
}

/** `nameFilter` over a catalog query's response, a page or a bare list; no options until it loads. */
export function useCatalogFilter(
  field: string,
  label: string,
  response: { body: unknown } | undefined,
): FilterFieldConfig {
  return useMemo(() => {
    const rows = CatalogBodySchema.safeParse(response?.body);
    return nameFilter(field, label, rows.success ? rows.data : undefined);
  }, [field, label, response]);
}

/** A large catalog (devices, models, circuits) matched by typed name: equals, not equals or contains. */
export function textFilter(field: string, label: string): FilterFieldConfig {
  return { field, label, type: 'string' };
}

export function numberFilter(field: string, label: string): FilterFieldConfig {
  return { field, label, type: 'number' };
}

export function dateFilter(field: string, label: string): FilterFieldConfig {
  return { field, label, type: 'date' };
}

export function yesNoFilter(field: string, label: string): FilterFieldConfig {
  return enumFilter(field, label, YES_NO_OPTIONS);
}
