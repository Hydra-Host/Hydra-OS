export const EMPTY_TABLE_SEARCH = {
  page: undefined,
  pageSize: undefined,
  sort: undefined,
  search: undefined,
};

export type TableSearch = {
  page: number | undefined;
  pageSize: number | undefined;
  sort: string | undefined;
  search: string | undefined;
  /** Column picker (`useServerTable`), row side panel (`EntityPanel`) and filter pill state; optional so plain list links need not set them. */
  columns?: string;
  panel?: string;
  filters?: string;
};

export function validateTableSearch(search: Readonly<Record<string, unknown>>): TableSearch {
  return {
    page: typeof search.page === 'number' ? search.page : undefined,
    pageSize: typeof search.pageSize === 'number' ? search.pageSize : undefined,
    sort: typeof search.sort === 'string' ? search.sort : undefined,
    search: typeof search.search === 'string' ? search.search : undefined,
    ...(typeof search.columns === 'string' ? { columns: search.columns } : {}),
    ...(typeof search.panel === 'string' ? { panel: search.panel } : {}),
    ...(typeof search.filters === 'string' ? { filters: search.filters } : {}),
  };
}
