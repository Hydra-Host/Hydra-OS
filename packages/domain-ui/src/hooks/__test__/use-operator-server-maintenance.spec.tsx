// The server maintenance hooks on a mocked hub client: status and history queries (including disabled gating and
// refusals), plus enable/update/disable mutations and cache invalidation.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const operatorGetServerMaintenance = vi.fn();
const operatorListServerMaintenanceHistory = vi.fn();
const operatorEnableServerMaintenance = vi.fn();
const operatorUpdateServerMaintenance = vi.fn();
const operatorDisableServerMaintenance = vi.fn();

vi.mock('../operator-api', () => ({
  operatorApi: {
    operatorGetServerMaintenance: (...args: unknown[]) => operatorGetServerMaintenance(...args),
    operatorListServerMaintenanceHistory: (...args: unknown[]) => operatorListServerMaintenanceHistory(...args),
    operatorEnableServerMaintenance: (...args: unknown[]) => operatorEnableServerMaintenance(...args),
    operatorUpdateServerMaintenance: (...args: unknown[]) => operatorUpdateServerMaintenance(...args),
    operatorDisableServerMaintenance: (...args: unknown[]) => operatorDisableServerMaintenance(...args),
  },
}));

import {
  operatorServerMaintenanceHistoryKey,
  operatorServerMaintenanceStatusKey,
  useDisableOperatorServerMaintenance,
  useEnableOperatorServerMaintenance,
  useOperatorServerMaintenanceHistory,
  useOperatorServerMaintenanceStatus,
  useUpdateOperatorServerMaintenance,
} from '../use-operator-server-maintenance';

const SERVER_ID = '11111111-1111-4111-8111-111111111111';

const RECORD = {
  id: 'm-1',
  deviceId: SERVER_ID,
  reason: 'DIMM replacement',
  message: 'Scheduled hardware maintenance',
  expectedEndAt: '2026-12-02T00:00:00.000Z',
  enabledAt: '2026-12-01T00:00:00.000Z',
  enabledByEmail: 'ops@example.com',
  disabledAt: null,
  disabledByEmail: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

function createWrapper() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { client, wrapper };
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('useOperatorServerMaintenanceStatus', () => {
  it('returns the active window of a 200 answer for the server it was given', async () => {
    operatorGetServerMaintenance.mockResolvedValue({ status: 200, body: { active: RECORD } });
    const { wrapper } = createWrapper();
    const { result } = renderHook(() => useOperatorServerMaintenanceStatus(SERVER_ID), { wrapper });

    expect(result.current).toEqual({ active: null, isPending: true, isError: false, error: null });
    await waitFor(() => expect(result.current.isPending).toBe(false));
    expect(result.current).toEqual({ active: RECORD, isPending: false, isError: false, error: null });
    expect(operatorGetServerMaintenance).toHaveBeenCalledWith({ params: { id: SERVER_ID } });
  });

  it('returns null when no maintenance window is open', async () => {
    operatorGetServerMaintenance.mockResolvedValue({ status: 200, body: { active: null } });
    const { wrapper } = createWrapper();
    const { result } = renderHook(() => useOperatorServerMaintenanceStatus(SERVER_ID), { wrapper });

    await waitFor(() => expect(result.current.isPending).toBe(false));
    expect(result.current).toEqual({ active: null, isPending: false, isError: false, error: null });
  });

  it('sends no request when disabled', () => {
    const { wrapper } = createWrapper();
    const { result } = renderHook(() => useOperatorServerMaintenanceStatus(SERVER_ID, false), { wrapper });

    expect(operatorGetServerMaintenance).not.toHaveBeenCalled();
    expect(result.current.active).toBeNull();
    expect(result.current.isError).toBe(false);
  });

  it('surfaces a refused response as the error', async () => {
    const refusal = { status: 403, body: { message: 'Forbidden' } };
    operatorGetServerMaintenance.mockResolvedValue(refusal);
    const { wrapper } = createWrapper();
    const { result } = renderHook(() => useOperatorServerMaintenanceStatus(SERVER_ID), { wrapper });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error).toBe(refusal);
    expect(result.current.active).toBeNull();
  });
});

describe('useOperatorServerMaintenanceHistory', () => {
  it('returns the records of a 200 answer for the server it was given', async () => {
    operatorListServerMaintenanceHistory.mockResolvedValue({ status: 200, body: { records: [RECORD] } });
    const { wrapper } = createWrapper();
    const { result } = renderHook(() => useOperatorServerMaintenanceHistory(SERVER_ID), { wrapper });

    expect(result.current).toEqual({ records: [], isPending: true, error: null });
    await waitFor(() => expect(result.current.isPending).toBe(false));
    expect(result.current.records).toEqual([RECORD]);
    expect(operatorListServerMaintenanceHistory).toHaveBeenCalledWith({ params: { id: SERVER_ID } });
  });

  it('sends no request when disabled', () => {
    const { wrapper } = createWrapper();
    const { result } = renderHook(() => useOperatorServerMaintenanceHistory(SERVER_ID, false), { wrapper });

    expect(operatorListServerMaintenanceHistory).not.toHaveBeenCalled();
    expect(result.current.records).toEqual([]);
  });

  it('surfaces a refused response as the error and no records', async () => {
    const refusal = { status: 403, body: { message: 'Forbidden' } };
    operatorListServerMaintenanceHistory.mockResolvedValue(refusal);
    const { wrapper } = createWrapper();
    const { result } = renderHook(() => useOperatorServerMaintenanceHistory(SERVER_ID), { wrapper });

    await waitFor(() => expect(result.current.error).not.toBeNull());
    expect(result.current.error).toBe(refusal);
    expect(result.current.isPending).toBe(false);
    expect(result.current.records).toEqual([]);
  });
});

describe('server maintenance mutations', () => {
  it('enables maintenance, sends the payload, and invalidates status and history', async () => {
    operatorEnableServerMaintenance.mockResolvedValue({ status: 200, body: { active: RECORD } });
    const { client, wrapper } = createWrapper();
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
    const { result } = renderHook(() => useEnableOperatorServerMaintenance(SERVER_ID), { wrapper });

    const body = { reason: 'DIMM replacement', message: 'Scheduled hardware maintenance' };
    const response = await act(() => result.current.mutateAsync(body));

    expect(response).toEqual({ active: RECORD });
    expect(operatorEnableServerMaintenance).toHaveBeenCalledWith({ params: { id: SERVER_ID }, body });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: operatorServerMaintenanceStatusKey(SERVER_ID) });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: operatorServerMaintenanceHistoryKey(SERVER_ID) });
  });

  it('rejects enable with the non-200 response on 409 without invalidating', async () => {
    const conflict = { status: 409, body: { message: 'Server is already in maintenance' } };
    operatorEnableServerMaintenance.mockResolvedValue(conflict);
    const { client, wrapper } = createWrapper();
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
    const { result } = renderHook(() => useEnableOperatorServerMaintenance(SERVER_ID), { wrapper });

    await expect(act(() => result.current.mutateAsync({ reason: 'RMA' }))).rejects.toBe(conflict);
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('updates maintenance, sends explicit nulls, and invalidates status and history', async () => {
    operatorUpdateServerMaintenance.mockResolvedValue({ status: 200, body: { active: RECORD } });
    const { client, wrapper } = createWrapper();
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
    const { result } = renderHook(() => useUpdateOperatorServerMaintenance(SERVER_ID), { wrapper });

    const body = { reason: 'Extended', message: null, expectedEndAt: null };
    const response = await act(() => result.current.mutateAsync(body));

    expect(response).toEqual({ active: RECORD });
    expect(operatorUpdateServerMaintenance).toHaveBeenCalledWith({ params: { id: SERVER_ID }, body });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: operatorServerMaintenanceStatusKey(SERVER_ID) });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: operatorServerMaintenanceHistoryKey(SERVER_ID) });
  });

  it('disables maintenance with an empty body and invalidates status and history', async () => {
    operatorDisableServerMaintenance.mockResolvedValue({ status: 200, body: { active: null } });
    const { client, wrapper } = createWrapper();
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
    const { result } = renderHook(() => useDisableOperatorServerMaintenance(SERVER_ID), { wrapper });

    const response = await act(() => result.current.mutateAsync());

    expect(response).toEqual({ active: null });
    expect(operatorDisableServerMaintenance).toHaveBeenCalledWith({ params: { id: SERVER_ID }, body: {} });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: operatorServerMaintenanceStatusKey(SERVER_ID) });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: operatorServerMaintenanceHistoryKey(SERVER_ID) });
  });

  it('rejects disable with the non-200 response on 404', async () => {
    const missing = { status: 404, body: { message: 'No active maintenance found for this server' } };
    operatorDisableServerMaintenance.mockResolvedValue(missing);
    const { wrapper } = createWrapper();
    const { result } = renderHook(() => useDisableOperatorServerMaintenance(SERVER_ID), { wrapper });

    await expect(act(() => result.current.mutateAsync())).rejects.toBe(missing);
  });
});
