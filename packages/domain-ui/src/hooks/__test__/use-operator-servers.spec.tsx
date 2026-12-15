// The server hook on a mocked hub client: the rows and the page of a 200 answer, the three query fields it sends,
// no request while disabled, the last page while the next one loads, and a refusal as the error.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const listOperatorServers = vi.fn();

vi.mock('../operator-api', () => ({
  operatorApi: { listOperatorServers: (...args: unknown[]) => listOperatorServers(...args) },
}));

import { useOperatorServers } from '../use-operator-servers';

const SERVERS = [
  { id: 'srv-1', name: 'gpu-node-1', zoneName: 'ord-1', gpuModel: 'H100', gpuCount: 8 },
  { id: 'srv-2', name: 'gpu-node-2', zoneName: null, gpuModel: null, gpuCount: 0 },
];
const META = { page: 1, pageSize: 20, totalItems: 2, totalPages: 1 };

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('useOperatorServers', () => {
  it('gives the rows and the page of a 200 answer', async () => {
    listOperatorServers.mockResolvedValue({ status: 200, body: { data: SERVERS, meta: META } });
    const { result } = renderHook(() => useOperatorServers({ page: 1, pageSize: 20 }, true), { wrapper });

    expect(result.current).toEqual({ devices: [], meta: undefined, isPending: true, isFetching: true, error: null });
    await waitFor(() => expect(result.current.isPending).toBe(false));
    expect(result.current).toEqual({ devices: SERVERS, meta: META, isPending: false, isFetching: false, error: null });
  });

  it('sends the page, the page size and the search, and no other field', async () => {
    listOperatorServers.mockResolvedValue({ status: 200, body: { data: [], meta: META } });
    const { result } = renderHook(
      () => useOperatorServers({ page: 2, pageSize: 50, search: 'h100', sort: 'name:asc', filters: 'zone:eq:a' }, true),
      { wrapper },
    );

    await waitFor(() => expect(result.current.isPending).toBe(false));
    expect(listOperatorServers).toHaveBeenCalledWith({ query: { page: 2, pageSize: 50, search: 'h100' } });
  });

  it('sends no request while it is disabled', () => {
    const { result } = renderHook(() => useOperatorServers({ page: 1, pageSize: 20 }, false), { wrapper });

    expect(listOperatorServers).not.toHaveBeenCalled();
    expect(result.current.devices).toEqual([]);
    expect(result.current.isFetching).toBe(false);
  });

  it('keeps the last page while the next one loads', async () => {
    let releaseNextPage: (value: unknown) => void = () => undefined;
    listOperatorServers.mockResolvedValueOnce({ status: 200, body: { data: SERVERS, meta: META } });
    listOperatorServers.mockReturnValueOnce(new Promise((resolve) => (releaseNextPage = resolve)));
    const { result, rerender } = renderHook(({ page }) => useOperatorServers({ page, pageSize: 20 }, true), {
      wrapper,
      initialProps: { page: 1 },
    });
    await waitFor(() => expect(result.current.isPending).toBe(false));

    rerender({ page: 2 });

    await waitFor(() => expect(result.current.isFetching).toBe(true));
    expect(result.current.devices).toEqual(SERVERS);
    expect(result.current.isPending).toBe(false);

    releaseNextPage({ status: 200, body: { data: [], meta: { ...META, page: 2 } } });
    await waitFor(() => expect(result.current.devices).toEqual([]));
  });

  it('gives the refused response as the error and no rows', async () => {
    const refusal = { status: 403, body: { message: 'Forbidden' } };
    listOperatorServers.mockResolvedValue(refusal);
    const { result } = renderHook(() => useOperatorServers({ page: 1, pageSize: 20 }, true), { wrapper });

    await waitFor(() => expect(result.current.error).not.toBeNull());
    expect(result.current.error).toBe(refusal);
    expect(result.current.devices).toEqual([]);
    expect(result.current.meta).toBeUndefined();
  });
});
