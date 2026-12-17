import type { DcimRackRole } from '@repo/database';
import { createPaginationConfig, type ModelFieldPaths } from '@repo/database/pagination';

type RackRoleField = ModelFieldPaths<DcimRackRole>;

export const rackRolePaginationConfig = createPaginationConfig<RackRoleField>({
  searchableFields: ['name', 'slug'],
  sortableFields: {
    name: 'name',
    createdAt: 'createdAt',
  },
  defaultSort: [{ field: 'name', direction: 'asc' }],
  defaultPageSize: 50,
});
