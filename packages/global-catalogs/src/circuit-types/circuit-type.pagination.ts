import type { CircuitType } from '@repo/database';
import { createPaginationConfig, type ModelFieldPaths } from '@repo/database/pagination';

type CircuitTypeField = ModelFieldPaths<CircuitType>;

export const circuitTypePaginationConfig = createPaginationConfig<CircuitTypeField>({
  searchableFields: ['name', 'slug'],
  sortableFields: {
    name: 'name',
    createdAt: 'createdAt',
  },
  defaultSort: [{ field: 'name', direction: 'asc' }],
  defaultPageSize: 50,
});
