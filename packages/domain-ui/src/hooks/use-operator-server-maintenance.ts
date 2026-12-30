import type {
  OperatorEnableMaintenanceRequest,
  OperatorServerMaintenanceRecord,
  OperatorServerMaintenanceStatusResponse,
  OperatorUpdateMaintenanceRequest,
} from '@repo/api-client';
import { type QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { okBody } from './api-errors';
import { operatorApi } from './operator-api';

export interface OperatorServerMaintenanceStatusState {
  active: OperatorServerMaintenanceRecord | null;
  isPending: boolean;
  isError: boolean;
  error: unknown;
}

export interface OperatorServerMaintenanceHistoryState {
  records: OperatorServerMaintenanceRecord[];
  isPending: boolean;
  error: unknown;
}

const NO_RECORDS: OperatorServerMaintenanceRecord[] = [];

export const operatorServerMaintenanceStatusKey = (serverId: string) =>
  ['operator-server-maintenance-status', serverId] as const;

export const operatorServerMaintenanceHistoryKey = (serverId: string) =>
  ['operator-server-maintenance-history', serverId] as const;

function invalidateServerMaintenance(queryClient: QueryClient, serverId: string) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: operatorServerMaintenanceStatusKey(serverId) }),
    queryClient.invalidateQueries({ queryKey: operatorServerMaintenanceHistoryKey(serverId) }),
  ]);
}

/** Active maintenance window of a server, or null when none is open, from the hub core operator route. */
export function useOperatorServerMaintenanceStatus(
  serverId: string,
  enabled = true,
): OperatorServerMaintenanceStatusState {
  const query = useQuery({
    queryKey: operatorServerMaintenanceStatusKey(serverId),
    queryFn: async () => okBody(await operatorApi.operatorGetServerMaintenance({ params: { id: serverId } })),
    enabled,
  });
  return {
    active: query.data?.active ?? null,
    isPending: query.isPending,
    isError: query.isError,
    error: query.error,
  };
}

/** Every maintenance window of a server, newest first, from the hub core operator route. */
export function useOperatorServerMaintenanceHistory(
  serverId: string,
  enabled = true,
): OperatorServerMaintenanceHistoryState {
  const query = useQuery({
    queryKey: operatorServerMaintenanceHistoryKey(serverId),
    queryFn: async () => okBody(await operatorApi.operatorListServerMaintenanceHistory({ params: { id: serverId } })),
    enabled,
  });
  return { records: query.data?.records ?? NO_RECORDS, isPending: query.isPending, error: query.error };
}

export function useEnableOperatorServerMaintenance(serverId: string) {
  const queryClient = useQueryClient();
  return useMutation<OperatorServerMaintenanceStatusResponse, unknown, OperatorEnableMaintenanceRequest>({
    mutationFn: async (body) =>
      okBody(await operatorApi.operatorEnableServerMaintenance({ params: { id: serverId }, body })),
    meta: { successMessage: 'Device maintenance enabled' },
    onSuccess: () => invalidateServerMaintenance(queryClient, serverId),
  });
}

export function useUpdateOperatorServerMaintenance(serverId: string) {
  const queryClient = useQueryClient();
  return useMutation<OperatorServerMaintenanceStatusResponse, unknown, OperatorUpdateMaintenanceRequest>({
    mutationFn: async (body) =>
      okBody(await operatorApi.operatorUpdateServerMaintenance({ params: { id: serverId }, body })),
    meta: { successMessage: 'Device maintenance updated' },
    onSuccess: () => invalidateServerMaintenance(queryClient, serverId),
  });
}

export function useDisableOperatorServerMaintenance(serverId: string) {
  const queryClient = useQueryClient();
  return useMutation<OperatorServerMaintenanceStatusResponse, unknown, void>({
    mutationFn: async () =>
      okBody(await operatorApi.operatorDisableServerMaintenance({ params: { id: serverId }, body: {} })),
    meta: { successMessage: 'Device maintenance disabled' },
    onSuccess: () => invalidateServerMaintenance(queryClient, serverId),
  });
}
