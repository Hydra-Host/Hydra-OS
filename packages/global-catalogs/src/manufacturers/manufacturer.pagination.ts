import type { Manufacturer } from '@repo/database';
import { createPaginationConfig, type ModelFieldPaths } from '@repo/database/pagination';

type ManufacturerField = ModelFieldPaths<Manufacturer>;

export const manufacturerPaginationConfig = createPaginationConfig<ManufacturerField>({
  searchableFields: ['name', 'slug', 'description'],
  filterFields: {},
  sortableFields: {
    name: 'name',
    slug: 'slug',
    createdAt: 'createdAt',
  },
  defaultSort: [{ field: 'name', direction: 'asc' }],
  defaultPageSize: 50,
});
