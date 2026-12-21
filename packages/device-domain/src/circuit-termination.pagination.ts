import { CircuitTerminationSide, type Circuit, type CircuitTermination } from '@repo/database';
import { createPaginationConfig, type ModelFieldPaths } from '@repo/database/pagination';

type CircuitTerminationField = ModelFieldPaths<CircuitTermination, { circuit: Circuit }>;

export const circuitTerminationPaginationConfig = createPaginationConfig<CircuitTerminationField>({
  searchableFields: ['xconnectId', 'description'],
  sortableFields: {
    circuit: 'circuit.cid',
    side: 'termSide',
    portSpeed: { field: 'portSpeed', nullsLast: true },
    upstreamSpeed: { field: 'upstreamSpeed', nullsLast: true },
    xconnectId: { field: 'xconnectId', nullsLast: true },
    createdAt: 'createdAt',
  },
  defaultSort: [
    { field: 'circuit', direction: 'asc' },
    { field: 'side', direction: 'asc' },
  ],
  defaultPageSize: 50,
  advancedFilterFields: {
    circuit: { prismaField: 'circuit.cid', type: 'string' },
    side: { prismaField: 'termSide', type: 'enum', allowedValues: Object.values(CircuitTerminationSide) },
    zone: { prismaField: 'zone.name', type: 'string', optionalRelation: true },
    provider: { prismaField: 'circuit.provider.name', type: 'string' },
    providerNetwork: { prismaField: 'providerNetwork.name', type: 'string', optionalRelation: true },
  },
});
