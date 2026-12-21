// The zone maintenance history hook on a mocked hub client: the records of a 200 answer, the zone it asks for,
// and a refusal that reaches the caller as the response object.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const operatorListZoneMaintenanceHistory = vi.fn();

vi.mock('../operator-api', () => ({
  operatorApi: {
    operatorListZoneMaintenanceHistory: (...args: unknown[]) => operatorListZoneMaintenanceHistory(...args),
  },
}));

import { useOperatorZoneMaintenanceHistory } from '../use-operator-zone-maintenance-history';

const RECORD = {
  id: 'm-1',
  zoneId: 'zone-1',
  reason: 'Power work',
  message: null,
  expectedEndAt: null,
  enabledAt: '2026-12-01T00:00:00.000Z',
  enabledByEmail: 'ops@example.com',
  disabledAt: null,
  disabledByEmail: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('useOperatorZoneMaintenanceHistory', () => {
  it('gives the records of a 200 answer for the zone it was given', async () => {
    operatorListZoneMaintenanceHistory.mockResolvedValue({ status: 200, body: { records: [RECORD] } });
    const { result } = renderHook(() => useOperatorZoneMaintenanceHistory('zone-1'), { wrapper });

    expect(result.current).toEqual({ records: [], isPending: true, error: null });
    await waitFor(() => expect(result.current.isPending).toBe(false));
    expect(result.current.records).toEqual([RECORD]);
    expect(operatorListZoneMaintenanceHistory).toHaveBeenCalledWith({ params: { zoneId: 'zone-1' } });
  });

  it('gives the refused response as the error and no records', async () => {
    const refusal = { status: 403, body: { message: 'Forbidden' } };
    operatorListZoneMaintenanceHistory.mockResolvedValue(refusal);
    const { result } = renderHook(() => useOperatorZoneMaintenanceHistory('zone-1'), { wrapper });

    await waitFor(() => expect(result.current.error).not.toBeNull());
    expect(result.current.error).toBe(refusal);
    expect(result.current.isPending).toBe(false);
    expect(result.current.records).toEqual([]);
  });
});
