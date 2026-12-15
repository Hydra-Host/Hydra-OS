import type { OperatorServer, PaginationMeta, PaginationQuery } from '@repo/api-client';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { okBody } from './api-errors';
import { operatorApi } from './operator-api';

export interface OperatorServersState {
  devices: OperatorServer[];
  meta: PaginationMeta | undefined;
  isPending: boolean;
  isFetching: boolean;
  error: unknown;
}

const NO_SERVERS: OperatorServer[] = [];

export function useOperatorServers(query: PaginationQuery, enabled: boolean): OperatorServersState {
  const { page, pageSize, search } = query;
  const result = useQuery({
    queryKey: ['operator-servers', { page, pageSize, search }],
    queryFn: async () => okBody(await operatorApi.listOperatorServers({ query: { page, pageSize, search } })),
    placeholderData: keepPreviousData,
    enabled,
  });
  return {
    devices: result.data?.data ?? NO_SERVERS,
    meta: result.data?.meta,
    isPending: result.isPending,
    isFetching: result.isFetching,
    error: result.error,
  };
}
