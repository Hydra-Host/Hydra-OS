// The organization hook on a mocked hub client: the rows and options of a 200 answer, the type it sends,
// and a refusal that reaches the caller as the response object.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const listOperatorOrganizations = vi.fn();

vi.mock('../operator-api', () => ({
  operatorApi: { listOperatorOrganizations: (...args: unknown[]) => listOperatorOrganizations(...args) },
}));

import { useOperatorOrganizations } from '../use-operator-organizations';

const ORGANIZATIONS = [
  { id: 'org-1', name: 'Acme Supply' },
  { id: 'org-2', name: 'Borealis' },
];

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('useOperatorOrganizations', () => {
  it('gives the rows and the options of a 200 answer', async () => {
    listOperatorOrganizations.mockResolvedValue({ status: 200, body: ORGANIZATIONS });
    const { result } = renderHook(() => useOperatorOrganizations('supply'), { wrapper });

    expect(result.current).toEqual({ organizations: [], options: [], isPending: true, error: null });
    await waitFor(() => expect(result.current.isPending).toBe(false));
    expect(result.current.organizations).toEqual(ORGANIZATIONS);
    expect(result.current.options).toEqual([
      { value: 'org-1', label: 'Acme Supply' },
      { value: 'org-2', label: 'Borealis' },
    ]);
    expect(result.current.error).toBeNull();
  });

  it('sends the type it was given', async () => {
    listOperatorOrganizations.mockResolvedValue({ status: 200, body: [] });
    const { result } = renderHook(() => useOperatorOrganizations('supplyWithDevices'), { wrapper });

    await waitFor(() => expect(result.current.isPending).toBe(false));
    expect(listOperatorOrganizations).toHaveBeenCalledWith({ query: { type: 'supplyWithDevices' } });
  });

  it('sends the type all by default', async () => {
    listOperatorOrganizations.mockResolvedValue({ status: 200, body: [] });
    const { result } = renderHook(() => useOperatorOrganizations(), { wrapper });

    await waitFor(() => expect(result.current.isPending).toBe(false));
    expect(listOperatorOrganizations).toHaveBeenCalledWith({ query: { type: 'all' } });
  });

  it('gives the refused response as the error and no rows', async () => {
    const refusal = { status: 403, body: { message: 'Forbidden' } };
    listOperatorOrganizations.mockResolvedValue(refusal);
    const { result } = renderHook(() => useOperatorOrganizations('supply'), { wrapper });

    await waitFor(() => expect(result.current.error).not.toBeNull());
    expect(result.current.error).toBe(refusal);
    expect(result.current.organizations).toEqual([]);
    expect(result.current.options).toEqual([]);
    expect(result.current.isPending).toBe(false);
  });
});
