import type { Region } from '@repo/database';
import { createPaginationConfig, type ModelFieldPaths } from '@repo/database/pagination';

type RegionField = ModelFieldPaths<Region>;

export const regionPaginationConfig = createPaginationConfig<RegionField>({
  searchableFields: ['name', 'slug'],
  filterFields: {},
  sortableFields: {
    name: 'name',
    slug: 'slug',
    priority: 'priority',
    createdAt: 'createdAt',
  },
  defaultSort: [
    { field: 'priority', direction: 'asc' },
    { field: 'name', direction: 'asc' },
  ],
  defaultPageSize: 50,
});
