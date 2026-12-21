import type { Circuit } from '@repo/database';
import { createPaginationConfig, type ModelFieldPaths } from '@repo/database/pagination';

type CircuitField = ModelFieldPaths<Circuit>;

const LIVE_TERMINATION = { deletedAt: null };

export const circuitPaginationConfig = createPaginationConfig<CircuitField>({
  searchableFields: ['cid', 'description'],
  filterFields: {
    providerId: 'providerId',
    circuitTypeId: 'circuitTypeId',
    status: 'status',
  },
  sortableFields: {
    cid: 'cid',
    status: 'status',
    commitRate: 'commitRate',
    installDate: { field: 'installDate', nullsLast: true },
    terminationDate: { field: 'terminationDate', nullsLast: true },
    createdAt: 'createdAt',
  },
  defaultSort: [{ field: 'cid', direction: 'asc' }],
  defaultPageSize: 50,
  advancedFilterFields: {
    provider: { prismaField: 'provider.name', type: 'string' },
    type: { prismaField: 'circuitType.name', type: 'string' },
    status: { prismaField: 'status', type: 'enum' },
    zone: { prismaField: 'terminations.some.zone.name', type: 'string', relationLiveWhere: LIVE_TERMINATION },
    providerNetwork: {
      prismaField: 'terminations.some.providerNetwork.name',
      type: 'string',
      relationLiveWhere: LIVE_TERMINATION,
    },
    commitRate: { prismaField: 'commitRate', type: 'number' },
    installDate: { prismaField: 'installDate', type: 'date' },
    terminationDate: { prismaField: 'terminationDate', type: 'date' },
  },
});
