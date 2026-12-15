// The server picker on a mocked hub client inside a memory router: the disabled message, the four columns, the ids
// it reports for a checked row, a removed chip and "Clear all", a locked row, and the permission text of a refusal.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const listOperatorServers = vi.fn();

vi.mock('../../hooks/operator-api', () => ({
  operatorApi: { listOperatorServers: (...args: unknown[]) => listOperatorServers(...args) },
}));

import { OperatorServerPicker } from '../operator-server-picker';

const SERVERS = [
  { id: 'srv-1', name: 'gpu-node-1', zoneName: 'ord-1', gpuModel: 'H100', gpuCount: 8 },
  { id: 'srv-2', name: 'gpu-node-2', zoneName: null, gpuModel: null, gpuCount: 0 },
];
const META = { page: 1, pageSize: 20, totalItems: 2, totalPages: 1 };
const DISABLED_MESSAGE = 'Select a lender organization above to choose devices.';

type PickerProps = Parameters<typeof OperatorServerPicker>[0];

function renderPicker(props: Partial<PickerProps> = {}) {
  const onChange = vi.fn();
  const rootRoute = createRootRoute();
  const pageRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/',
    component: () => (
      <OperatorServerPicker
        tableName="picker-spec"
        enabled
        disabledMessage={DISABLED_MESSAGE}
        selectedIds={[]}
        onChange={onChange}
        {...props}
      />
    ),
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([pageRoute]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return onChange;
}

beforeEach(() => {
  listOperatorServers.mockResolvedValue({ status: 200, body: { data: SERVERS, meta: META } });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('OperatorServerPicker', () => {
  it('shows the disabled message and sends no request while it is disabled', async () => {
    renderPicker({ enabled: false });

    expect(await screen.findByText(DISABLED_MESSAGE)).toBeInTheDocument();
    expect(screen.queryByRole('table')).toBeNull();
    expect(listOperatorServers).not.toHaveBeenCalled();
  });

  it('lists the servers under the columns ID, Device Name, GPU and Zone', async () => {
    renderPicker();

    expect(await screen.findByText('gpu-node-1')).toBeInTheDocument();
    const headers = screen.getAllByRole('columnheader').map((header) => header.textContent);
    expect(headers).toEqual(['', 'ID', 'Device Name', 'GPU', 'Zone']);
    expect(screen.getByText('srv-1')).toBeInTheDocument();
    expect(screen.getByText('H100 ×8')).toBeInTheDocument();
    expect(screen.getByText('ord-1')).toBeInTheDocument();
    expect(screen.getByText('No devices selected.')).toBeInTheDocument();
  });

  it('reports the selection with the id of a checked row added', async () => {
    const onChange = renderPicker({ selectedIds: ['srv-2'] });

    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select gpu-node-1' }));

    expect(onChange).toHaveBeenCalledWith(['srv-2', 'srv-1']);
  });

  it('reports the selection without the id of an unchecked row', async () => {
    const onChange = renderPicker({ selectedIds: ['srv-1', 'srv-2'] });

    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select gpu-node-1' }));

    expect(onChange).toHaveBeenCalledWith(['srv-2']);
  });

  it('shows a chip for each selected server and removes one by its button', async () => {
    const onChange = renderPicker({ selectedIds: ['srv-1', 'srv-2'] });

    expect(await screen.findByText('2 devices selected')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Remove gpu-node-2' }));

    expect(onChange).toHaveBeenCalledWith(['srv-1']);
  });

  it('reports an empty selection on "Clear all"', async () => {
    const onChange = renderPicker({ selectedIds: ['srv-1'] });

    expect(await screen.findByText('1 device selected')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }));

    expect(onChange).toHaveBeenCalledWith([]);
  });

  it('shows the locked label and no checkbox for a locked server', async () => {
    renderPicker({ lockedIds: new Set(['srv-1']), lockedLabel: 'Already linked to this organization' });

    expect(await screen.findByRole('img', { name: 'Already linked to this organization' })).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: 'Select gpu-node-1' })).toBeNull();
    expect(screen.getByRole('checkbox', { name: 'Select gpu-node-2' })).toBeInTheDocument();
  });

  it('shows the permission text when the server list is refused', async () => {
    listOperatorServers.mockResolvedValue({ status: 403, body: { message: 'Forbidden' } });
    renderPicker();

    expect(await screen.findByText('Permission denied')).toBeInTheDocument();
    expect(screen.getByText(/You don't have permission to view servers/)).toBeInTheDocument();
  });
});
