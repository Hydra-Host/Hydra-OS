import type { Colocation } from '@repo/database';
import { createPaginationConfig, type ModelFieldPaths } from '@repo/database/pagination';

type ColocationField = ModelFieldPaths<Colocation>;

const sortableFields = {
  name: 'name',
  createdAt: 'createdAt',
} as const;

export const colocationPaginationConfig = createPaginationConfig<ColocationField>({
  searchableFields: ['name'],
  filterFields: {},
  sortableFields,
  defaultSort: [{ field: 'name', direction: 'asc' }],
  defaultPageSize: 50,
});

// `internalName` is operator-only: a tenant search over it would reveal which labels exist.
export const colocationOperatorPaginationConfig = createPaginationConfig<ColocationField>({
  searchableFields: ['name', 'internalName'],
  filterFields: {},
  sortableFields,
  defaultSort: [{ field: 'name', direction: 'asc' }],
  defaultPageSize: 50,
});
