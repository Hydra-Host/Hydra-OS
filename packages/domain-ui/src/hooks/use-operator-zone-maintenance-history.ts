import type { OperatorZoneMaintenanceRecord } from '@repo/api-client';
import { useQuery } from '@tanstack/react-query';
import { okBody } from './api-errors';
import { operatorApi } from './operator-api';

export interface OperatorZoneMaintenanceHistoryState {
  records: OperatorZoneMaintenanceRecord[];
  isPending: boolean;
  error: unknown;
}

const NO_RECORDS: OperatorZoneMaintenanceRecord[] = [];

export const operatorZoneMaintenanceHistoryKey = (zoneId: string) =>
  ['operator-zone-maintenance-history', zoneId] as const;

/** Every maintenance window of a zone, newest first, from the hub core operator route. */
export function useOperatorZoneMaintenanceHistory(zoneId: string): OperatorZoneMaintenanceHistoryState {
  const query = useQuery({
    queryKey: operatorZoneMaintenanceHistoryKey(zoneId),
    queryFn: async () => okBody(await operatorApi.operatorListZoneMaintenanceHistory({ params: { zoneId } })),
  });
  return { records: query.data?.records ?? NO_RECORDS, isPending: query.isPending, error: query.error };
}
