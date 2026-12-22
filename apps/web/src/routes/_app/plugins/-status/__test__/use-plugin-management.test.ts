// @vitest-environment jsdom
// the management state refetches on an interval only while the hub waits for a restart.
// a batch of edits goes out as one write. the management routes and the toasts are stubs.
import type { PluginLayerEdit } from '@repo/api-client';
import { act, renderHook } from '@testing-library/react';
import { toast } from 'sonner';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('~/lib/api', async () => ({ tsr: (await import('./management-fixture')).tsrStub }));

import {
  CONFLICT_TEXT,
  PLUGIN_MANAGEMENT_KEY,
  PLUGIN_STATUS_KEY,
  PluginManagementProvider,
  RESTART_POLL_INTERVAL_MS,
  restartStateOf,
  usePluginManagement,
} from '../use-plugin-management';
import { api, MANAGEMENT, PENDING, resetApi, setManagement } from './management-fixture';

const EDITS: PluginLayerEdit[] = [
  { kind: 'setting', package: '@acme/geocoder-a', key: 'region', value: 'us' },
  { kind: 'setting', package: '@acme/geocoder-a', key: 'retries', value: 5 },
];

beforeEach(() => {
  resetApi();
  vi.mocked(toast.error).mockReset();
});

const PROCESS = { hostname: 'hub-1', revision: 12, lastSeenAt: '2026-12-10T14:05:00.000Z' };

describe('restartStateOf', () => {
  it('holds while the hub must restart', () => {
    expect(restartStateOf({ ...MANAGEMENT, restartRequired: true }).awaiting).toBe(true);
  });

  it('holds while no live process runs the applied revision', () => {
    const process = { ...PROCESS, revision: 11 };

    expect(restartStateOf({ ...MANAGEMENT, processes: [process] })).toEqual({ awaiting: true, lagging: [process] });
    expect(restartStateOf({ ...MANAGEMENT, processes: [] })).toEqual({ awaiting: true, lagging: [] });
  });

  it('holds until every live process runs the applied revision', () => {
    const lagging = { ...PROCESS, hostname: 'hub-2', revision: 11 };

    expect(restartStateOf({ ...MANAGEMENT, processes: [PROCESS, lagging] })).toEqual({ awaiting: true, lagging: [lagging] });
    expect(restartStateOf({ ...MANAGEMENT, processes: [PROCESS, { ...PROCESS, hostname: 'hub-2' }] })).toEqual({
      awaiting: false,
      lagging: [],
    });
  });

  it('does not hold when the one live process runs the applied revision', () => {
    expect(restartStateOf(MANAGEMENT)).toEqual({ awaiting: false, lagging: [] });
  });

  it('does not hold with no applied revision', () => {
    expect(restartStateOf({ ...MANAGEMENT, appliedRevision: null, bootedRevision: null, processes: [] }).awaiting).toBe(
      false,
    );
  });

  it('does not hold with no state', () => {
    expect(restartStateOf(undefined)).toEqual({ awaiting: false, lagging: [] });
  });
});

describe('usePluginManagement', () => {
  function interval(data?: { status: number; body: unknown }): number | false | undefined {
    renderHook(() => usePluginManagement(), { wrapper: PluginManagementProvider });
    return api.managementOptions?.refetchInterval?.({ state: { data } });
  }

  it('refetches on the restart interval while the state waits for a restart', () => {
    expect(RESTART_POLL_INTERVAL_MS).toBe(10_000);
    expect(interval({ status: 200, body: { ...MANAGEMENT, restartRequired: true } })).toBe(RESTART_POLL_INTERVAL_MS);
    expect(interval({ status: 200, body: { ...MANAGEMENT, processes: [] } })).toBe(RESTART_POLL_INTERVAL_MS);
  });

  it('keeps polling while one of several processes runs another revision', () => {
    const processes = [PROCESS, { ...PROCESS, hostname: 'hub-2', revision: 11 }];

    expect(interval({ status: 200, body: { ...MANAGEMENT, processes } })).toBe(RESTART_POLL_INTERVAL_MS);
  });

  it('does not refetch on an interval in a settled state', () => {
    expect(interval({ status: 200, body: MANAGEMENT })).toBe(false);
  });

  it('does not refetch on an interval with no state', () => {
    expect(interval(undefined)).toBe(false);
    expect(interval({ status: 403, body: { message: 'Forbidden' } })).toBe(false);
  });

  it('keeps the last state with no error when a poll fails while the hub restarts', () => {
    api.management = {
      data: { status: 200, body: { ...MANAGEMENT, restartRequired: true } },
      isError: true,
      isPending: false,
    };

    const { result } = renderHook(() => usePluginManagement(), { wrapper: PluginManagementProvider });

    expect(result.current.state).toEqual({ ...MANAGEMENT, restartRequired: true });
    expect(result.current.isError).toBe(false);
  });

  it('reports an error when the request fails with no state to keep', () => {
    api.management = { isError: true, isPending: false };

    const { result } = renderHook(() => usePluginManagement(), { wrapper: PluginManagementProvider });

    expect(result.current.state).toBeUndefined();
    expect(result.current.isError).toBe(true);
  });

  it('refetches the status query on each poll tick while it waits and once more when the restart is confirmed', () => {
    const statusCalls = () =>
      api.invalidate.mock.calls.filter(([filters]) => filters.queryKey === PLUGIN_STATUS_KEY).length;
    api.management = { ...api.management, data: { status: 200, body: { ...MANAGEMENT, restartRequired: true } } };

    const { rerender } = renderHook(() => usePluginManagement(), { wrapper: PluginManagementProvider });
    expect(statusCalls()).toBe(1);
    expect(api.invalidate).toHaveBeenCalledWith({ queryKey: PLUGIN_STATUS_KEY }, { cancelRefetch: false });

    api.management = { ...api.management, dataUpdatedAt: 2 };
    rerender();
    expect(statusCalls()).toBe(2);

    rerender();
    expect(statusCalls()).toBe(2);

    api.management = { ...api.management, data: { status: 200, body: MANAGEMENT }, dataUpdatedAt: 3 };
    rerender();
    expect(statusCalls()).toBe(3);

    api.management = { ...api.management, dataUpdatedAt: 4 };
    rerender();
    expect(statusCalls()).toBe(3);
  });

  it('does not refetch the status query in a settled state', () => {
    renderHook(() => usePluginManagement(), { wrapper: PluginManagementProvider });

    expect(api.invalidate).not.toHaveBeenCalled();
  });

  it('exposes the restart state that it derives from the state', () => {
    const lagging = { ...PROCESS, hostname: 'hub-2', revision: 11 };
    api.management = { ...api.management, data: { status: 200, body: { ...MANAGEMENT, processes: [PROCESS, lagging] } } };

    const { result } = renderHook(() => usePluginManagement(), { wrapper: PluginManagementProvider });

    expect(result.current.restart).toEqual({ awaiting: true, lagging: [lagging] });
  });

  it('sends the pending version, or the version of the cleared set when nothing is pending', async () => {
    api.discard.mockResolvedValue({ status: 200, body: MANAGEMENT });
    api.apply.mockResolvedValue({ status: 200, body: MANAGEMENT });
    api.management = { ...api.management, data: { status: 200, body: { ...MANAGEMENT, pending: PENDING } } };
    const first = renderHook(() => usePluginManagement(), { wrapper: PluginManagementProvider });

    await first.result.current.discard();
    expect(api.discard).toHaveBeenLastCalledWith({ body: { version: 4 } });

    api.management = { ...api.management, data: { status: 200, body: { ...MANAGEMENT, pendingVersion: 9 } } };
    const second = renderHook(() => usePluginManagement(), { wrapper: PluginManagementProvider });

    await second.result.current.apply();
    expect(api.apply).toHaveBeenLastCalledWith({ body: { version: 9 } });
  });

  it('refreshes the management state when the hub checked another version than the one that it sent', async () => {
    api.check.mockResolvedValue({ status: 200, body: { ok: true, errors: [], warnings: [], version: 5 } });
    api.management = { ...api.management, data: { status: 200, body: { ...MANAGEMENT, pending: PENDING } } };

    const { result } = renderHook(() => usePluginManagement(), { wrapper: PluginManagementProvider });
    await result.current.check();

    expect(api.invalidate).toHaveBeenCalledWith({ queryKey: PLUGIN_MANAGEMENT_KEY });
  });

  it('does not refresh the management state when the checked version matches', async () => {
    api.check.mockResolvedValue({ status: 200, body: { ok: true, errors: [], warnings: [], version: 4 } });
    api.management = { ...api.management, data: { status: 200, body: { ...MANAGEMENT, pending: PENDING } } };

    const { result } = renderHook(() => usePluginManagement(), { wrapper: PluginManagementProvider });
    await result.current.check();

    expect(api.invalidate).not.toHaveBeenCalled();
  });

  it('sends a batch of edits as one write with the version that it read, then reads the state again', async () => {
    setManagement({ ...MANAGEMENT, pending: PENDING });
    api.putMany.mockResolvedValue({ status: 200, body: MANAGEMENT });
    const { result } = renderHook(() => usePluginManagement(), { wrapper: PluginManagementProvider });

    let stored: boolean | undefined;
    await act(async () => {
      stored = await result.current.editMany(EDITS);
    });

    expect(stored).toBe(true);
    expect(api.putMany).toHaveBeenCalledTimes(1);
    expect(api.putMany).toHaveBeenCalledWith({ body: { edits: EDITS, version: PENDING.version } });
    expect(api.put).not.toHaveBeenCalled();
    expect(api.invalidate).toHaveBeenCalledWith({ queryKey: PLUGIN_MANAGEMENT_KEY });
    expect(api.invalidate).toHaveBeenCalledWith({ queryKey: PLUGIN_STATUS_KEY });
    expect(result.current.busy).toBe(false);
  });

  it('answers false for a refused batch, reports it and reads the state again', async () => {
    api.putMany.mockRejectedValue({ status: 409, body: { message: 'stale version' } });
    const { result } = renderHook(() => usePluginManagement(), { wrapper: PluginManagementProvider });

    let stored: boolean | undefined;
    await act(async () => {
      stored = await result.current.editMany(EDITS);
    });

    expect(stored).toBe(false);
    expect(toast.error).toHaveBeenCalledWith(CONFLICT_TEXT);
    expect(api.invalidate).toHaveBeenCalledWith({ queryKey: PLUGIN_MANAGEMENT_KEY });
  });
});
