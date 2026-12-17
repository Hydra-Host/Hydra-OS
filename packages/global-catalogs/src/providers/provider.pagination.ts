import type { Provider } from '@repo/database';
import { createPaginationConfig, type ModelFieldPaths } from '@repo/database/pagination';

type ProviderField = ModelFieldPaths<Provider>;

export const providerPaginationConfig = createPaginationConfig<ProviderField>({
  searchableFields: ['name', 'slug'],
  sortableFields: {
    name: 'name',
    createdAt: 'createdAt',
  },
  defaultSort: [{ field: 'name', direction: 'asc' }],
  defaultPageSize: 50,
});

/** Operator list: also searches the free-text fields, sorts by slug and keeps the 20-row default page. */
export const operatorProviderPaginationConfig = createPaginationConfig<ProviderField>({
  searchableFields: ['name', 'slug', 'description', 'comments'],
  filterFields: {},
  sortableFields: {
    name: 'name',
    slug: 'slug',
    createdAt: 'createdAt',
  },
  defaultSort: [{ field: 'name', direction: 'asc' }],
});
