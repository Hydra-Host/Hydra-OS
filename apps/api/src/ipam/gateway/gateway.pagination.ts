import type { Gateway, Vrf } from '@repo/database';
import { createPaginationConfig, type ModelFieldPaths } from '@repo/database/pagination';

export const gatewayPaginationConfig = createPaginationConfig<ModelFieldPaths<Gateway, { vrf: Vrf }>>({
  searchableFields: ['vrf.name'],
  filterFields: { vrfId: 'vrfId', prefixId: 'prefixId' },
  sortableFields: { routingPriority: { field: 'routingPriority', nullsLast: true }, createdAt: 'createdAt' },
  defaultSort: [{ field: 'createdAt', direction: 'desc' }],
  defaultPageSize: 50,
  advancedFilterFields: {
    zone: { prismaField: 'prefix.zone.name', type: 'string', optionalRelation: true },
  },
});
