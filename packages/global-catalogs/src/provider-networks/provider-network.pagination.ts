import { PROVIDER_NETWORK_ADVANCED_FILTERS, type ProviderNetwork } from '@repo/database';
import { createPaginationConfig, type ModelFieldPaths } from '@repo/database/pagination';

type ProviderNetworkField = ModelFieldPaths<ProviderNetwork>;

export const providerNetworkPaginationConfig = createPaginationConfig<ProviderNetworkField>({
  searchableFields: ['name', 'description'],
  filterFields: {
    providerId: 'providerId',
  },
  sortableFields: {
    name: 'name',
    createdAt: 'createdAt',
  },
  defaultSort: [{ field: 'name', direction: 'asc' }],
  advancedFilterFields: PROVIDER_NETWORK_ADVANCED_FILTERS,
  defaultPageSize: 50,
});

/** Operator list: also searches the comments and keeps the 20-row default page. */
export const operatorProviderNetworkPaginationConfig = createPaginationConfig<ProviderNetworkField>({
  searchableFields: ['name', 'description', 'comments'],
  filterFields: {
    providerId: 'providerId',
  },
  sortableFields: {
    name: 'name',
    createdAt: 'createdAt',
  },
  defaultSort: [{ field: 'name', direction: 'asc' }],
  advancedFilterFields: PROVIDER_NETWORK_ADVANCED_FILTERS,
});
