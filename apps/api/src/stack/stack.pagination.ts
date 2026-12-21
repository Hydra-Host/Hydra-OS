import type { Stack } from '@repo/database';
import { createPaginationConfig, type ModelFieldPaths } from '@repo/database/pagination';

type StackField = ModelFieldPaths<Stack>;

export const stackPaginationConfig = createPaginationConfig<StackField>({
  searchableFields: ['name'],
  filterFields: {
    phase: 'phase',
    zoneId: 'zoneId',
  },
  sortableFields: {
    name: 'name',
    phase: 'phase',
    createdAt: 'createdAt',
    updatedAt: 'updatedAt',
  },
  defaultSort: [{ field: 'createdAt', direction: 'desc' }],
  advancedFilterFields: {
    zone: { prismaField: 'zone.name', type: 'string', optionalRelation: true },
  },
});
