// Proves a repeat click on Create Zone cannot create a second zone, and that a pending zone is announced.
// Validation is stubbed out; invalidateQueries is held open to reproduce the window after the mutation settles.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { type ComponentType, type ReactNode, Suspense } from 'react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { createZone, navigate, toastInfo } = vi.hoisted(() => ({
  createZone: vi.fn(),
  navigate: vi.fn(),
  toastInfo: vi.fn(),
}));

vi.mock('~/lib/api', () => ({
  tsr: {
    getOrganizationContacts: {
      useQuery: () => ({
        data: { status: 200, body: { contacts: [] } },
        isPending: false,
        isError: false,
      }),
    },
    createZone: { useMutation: () => ({ mutateAsync: createZone, isPending: false }) },
  },
}));
vi.mock('~/components/address-autocomplete', () => ({ AddressAutocomplete: () => null }));
vi.mock('sonner', () => ({ toast: { info: toastInfo } }));
vi.mock('@hookform/resolvers/zod', () => ({
  zodResolver: () => async (values: unknown) => ({ values, errors: {} }),
}));
vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-router')>()),
  createFileRoute: () => (options: { component: ComponentType }) => ({ options }),
  useNavigate: () => navigate,
  useBlocker: () => undefined,
  Link: ({ children }: { children: ReactNode }) => <a>{children}</a>,
}));

import { Route } from './create';

beforeAll(() => {
  class ResizeObserverMock {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', ResizeObserverMock);
});

beforeEach(() => {
  createZone.mockReset().mockResolvedValue({ status: 201, body: { id: 'zone-1', approvalState: 'APPROVED' } });
  navigate.mockReset();
  toastInfo.mockReset();
});

async function renderCreateZone() {
  const CreateZone = Route.options.component;
  if (!CreateZone) throw new Error('create zone route has no component');
  if ('preload' in CreateZone && typeof CreateZone.preload === 'function') await CreateZone.preload();
  const queryClient = new QueryClient();
  let releaseInvalidate = () => {};
  vi.spyOn(queryClient, 'invalidateQueries').mockImplementation(
    () => new Promise<void>((resolve) => (releaseInvalidate = resolve)),
  );
  render(
    <QueryClientProvider client={queryClient}>
      <Suspense>
        <CreateZone />
      </Suspense>
    </QueryClientProvider>,
  );
  const submit = await screen.findByRole('button', { name: 'Create Zone' });
  return { queryClient, submit, release: () => releaseInvalidate() };
}

describe('create zone double submit', () => {
  it('creates exactly one zone when Create Zone is clicked again while the create settles', async () => {
    const { queryClient, submit, release } = await renderCreateZone();

    fireEvent.click(submit);
    await waitFor(() => expect(createZone).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(queryClient.invalidateQueries).toHaveBeenCalled());
    expect(submit).toBeDisabled();
    fireEvent.click(submit);

    release();
    await waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: '/dcim/zones' }));

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(createZone).toHaveBeenCalledTimes(1);
  });

  it('announces a pending zone before it navigates to the list', async () => {
    createZone.mockResolvedValue({ status: 201, body: { id: 'zone-1', approvalState: 'PENDING' } });
    const { submit, release } = await renderCreateZone();

    fireEvent.click(submit);
    await waitFor(() => expect(createZone).toHaveBeenCalledTimes(1));
    release();

    await waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: '/dcim/zones' }));
    expect(toastInfo).toHaveBeenCalledTimes(1);
  });

  it('shows no pending notice for an approved zone', async () => {
    const { submit, release } = await renderCreateZone();

    fireEvent.click(submit);
    await waitFor(() => expect(createZone).toHaveBeenCalledTimes(1));
    release();

    await waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: '/dcim/zones' }));
    expect(toastInfo).not.toHaveBeenCalled();
  });
});
