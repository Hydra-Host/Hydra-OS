import type { Connection } from '@repo/api-client';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { useUpdateInterface, useUpdateCable, useDeleteCable, granted } = vi.hoisted(() => ({
  useUpdateInterface: vi.fn(),
  useUpdateCable: vi.fn(),
  useDeleteCable: vi.fn(),
  granted: { permissions: new Set(['dcim:create', 'dcim:update', 'dcim:delete']), isLoading: false },
}));

vi.mock('~/hooks/use-permissions', () => ({
  usePermissions: () => {
    const can = (resource: string, action: string) => granted.permissions.has(`${resource}:${action}`);
    return {
      can,
      gate: (resource: string, action: string) => ({
        visible: granted.isLoading || can(resource, action),
        disabled: granted.isLoading,
      }),
      isLoading: granted.isLoading,
      permissions: granted.permissions,
    };
  },
}));

vi.mock('~/lib/api', () => ({
  tsr: {
    updateDcimInterface: { useMutation: useUpdateInterface },
    updateDcimCable: { useMutation: useUpdateCable },
    deleteDcimCable: { useMutation: useDeleteCable },
  },
}));

import { CableCell, ConnectionActions, ConnectionCard, ConnectionCell, FarEndCell } from '../connection-card';

window.scrollTo = vi.fn();

const cable = { id: 'c1', label: 'C-0042', status: 'CONNECTED' as const };
const complete: Connection = {
  cable,
  connectedEndpoint: {
    cable,
    port: { id: 'if-2', name: 'swp12', type: 'INTERFACE' },
    device: { id: 'd-2', name: 'leaf-01', role: 'Switch' },
    circuit: null,
  },
  pathStatus: 'complete',
  occupied: true,
};
const notCabled: Connection = { cable: null, connectedEndpoint: null, pathStatus: 'notCabled', occupied: false };
const port = { type: 'INTERFACE' as const, id: 'if-1', deviceId: 'd-1' };

function renderInRouter(node: ReactNode) {
  const rootRoute = createRootRoute({ component: () => node });
  const router = createRouter({ routeTree: rootRoute, history: createMemoryHistory({ initialEntries: ['/'] }) });
  return render(<RouterProvider router={router} />);
}

describe('ConnectionCard (web)', () => {
  const updateInterface = vi.fn();
  const updateCable = vi.fn();
  const deleteCable = vi.fn();
  const onChanged = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    granted.permissions = new Set(['dcim:create', 'dcim:update', 'dcim:delete']);
    granted.isLoading = false;
    useUpdateInterface.mockReturnValue({ mutate: updateInterface, isPending: false });
    useUpdateCable.mockReturnValue({ mutate: updateCable, isPending: false });
    useDeleteCable.mockReturnValue({ mutate: deleteCable, isPending: false });
  });

  it('links the cable and far-end port chips and names the far-end device', async () => {
    renderInRouter(<ConnectionCard port={port} connection={complete} onChanged={onChanged} />);

    expect(await screen.findByRole('link', { name: /C-0042/ })).toHaveAttribute('href', '/dcim/cables/c1');
    expect(screen.getByRole('link', { name: /swp12/ })).toHaveAttribute('href', '/dcim/interfaces/if-2');
    expect(screen.getByText('leaf-01')).toBeInTheDocument();
    expect(screen.getByText('Complete')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Trace/ })).toHaveAttribute(
      'href',
      '/dcim/connections/trace/interface/if-1',
    );
  });

  it('offers no trace for a port without a cable', async () => {
    renderInRouter(<ConnectionCard port={port} connection={notCabled} onChanged={onChanged} />);

    expect(await screen.findByText('Not cabled')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Trace/ })).not.toBeInTheDocument();
  });

  it('toggles markConnected through updateDcimInterface', async () => {
    renderInRouter(<ConnectionCard port={port} connection={notCabled} markConnected={false} onChanged={onChanged} />);

    fireEvent.click(await screen.findByRole('switch'));

    expect(updateInterface).toHaveBeenCalledWith({ params: { id: 'if-1' }, body: { markConnected: true } });
  });

  it('hides the switch for port kinds without markConnected', async () => {
    renderInRouter(<ConnectionCard port={port} connection={notCabled} onChanged={onChanged} />);

    await screen.findByText('Not cabled');
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('offers Connect with the A side prefilled when not cabled', async () => {
    renderInRouter(<ConnectionCard port={port} connection={notCabled} onChanged={onChanged} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Connection actions' }));

    const connect = await screen.findByRole('menuitem', { name: 'Connect' });
    expect(connect).toHaveAttribute('href', '/dcim/cables/create?aDeviceId=d-1&aType=INTERFACE&aPortId=if-1');
  });

  it('marks the cable planned through updateDcimCable', async () => {
    renderInRouter(<ConnectionCard port={port} connection={complete} onChanged={onChanged} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Connection actions' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Mark planned' }));

    expect(updateCable).toHaveBeenCalledWith({ params: { id: 'c1' }, body: { status: 'PLANNED' } });
    expect(screen.queryByRole('menuitem', { name: 'Mark connected' })).toBeNull();
  });

  it('disconnects only after confirming', async () => {
    renderInRouter(<ConnectionCard port={port} connection={complete} onChanged={onChanged} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Connection actions' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Disconnect' }));
    expect(deleteCable).not.toHaveBeenCalled();

    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect' }));

    expect(deleteCable).toHaveBeenCalledWith({ params: { id: 'c1' }, body: {} });
  });

  it('offers a reader who can only create cables no actions on a cabled port', async () => {
    granted.permissions = new Set(['dcim:create']);
    renderInRouter(<ConnectionCard port={port} connection={complete} markConnected onChanged={onChanged} />);

    expect(await screen.findByRole('link', { name: /Trace/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Connection actions' })).toBeNull();
    expect(screen.getByRole('switch')).toHaveAttribute('aria-disabled', 'true');
  });

  it('still offers Connect on a free port to a reader who can only create cables', async () => {
    granted.permissions = new Set(['dcim:create']);
    renderInRouter(<ConnectionCard port={port} connection={notCabled} onChanged={onChanged} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Connection actions' }));

    expect(await screen.findByRole('menuitem', { name: 'Connect' })).toBeInTheDocument();
  });
});

describe('ConnectionCell (web)', () => {
  it('renders cable and far end chips', async () => {
    renderInRouter(<ConnectionCell connection={complete} />);

    expect(await screen.findByRole('link', { name: /C-0042/ })).toHaveAttribute('href', '/dcim/cables/c1');
    expect(screen.getByText('leaf-01')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /swp12/ })).toBeInTheDocument();
  });

  it('renders the em dash when not cabled', async () => {
    renderInRouter(<ConnectionCell connection={notCabled} />);

    expect(await screen.findByText('—')).toBeInTheDocument();
  });
});

describe('ConnectionActions (web)', () => {
  beforeEach(() => {
    granted.permissions = new Set(['dcim:create', 'dcim:update', 'dcim:delete']);
    granted.isLoading = false;
    useUpdateCable.mockReturnValue({ mutate: vi.fn(), isPending: false });
    useDeleteCable.mockReturnValue({ mutate: vi.fn(), isPending: false });
  });

  it('adds a Trace item linking to the trace page for table rows', async () => {
    renderInRouter(<ConnectionActions port={port} connection={complete} onChanged={vi.fn()} withTrace />);

    fireEvent.click(await screen.findByRole('button', { name: 'Connection actions' }));

    expect(await screen.findByRole('menuitem', { name: 'Trace' })).toHaveAttribute(
      'href',
      '/dcim/connections/trace/interface/if-1',
    );
    expect(screen.getByRole('menuitem', { name: 'Disconnect' })).toBeInTheDocument();
  });

  it('lists the cable actions disabled while permissions load', async () => {
    granted.permissions = new Set();
    granted.isLoading = true;
    renderInRouter(<ConnectionActions port={port} connection={complete} onChanged={vi.fn()} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Connection actions' }));

    expect(await screen.findByRole('menuitem', { name: 'Mark planned' })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('menuitem', { name: 'Disconnect' })).toHaveAttribute('aria-disabled', 'true');
  });

  it('keeps only Trace for a reader who cannot change or remove the cable', async () => {
    granted.permissions = new Set(['dcim:create']);
    renderInRouter(<ConnectionActions port={port} connection={complete} onChanged={vi.fn()} withTrace />);

    fireEvent.click(await screen.findByRole('button', { name: 'Connection actions' }));

    expect(await screen.findByRole('menuitem', { name: 'Trace' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Mark planned' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Disconnect' })).toBeNull();
  });
});

describe('CableCell and FarEndCell (web)', () => {
  it('link the cable, far device and far port to the web pages', async () => {
    renderInRouter(
      <>
        <CableCell connection={complete} />
        <FarEndCell connection={complete} />
      </>,
    );

    expect(await screen.findByRole('link', { name: /C-0042/ })).toHaveAttribute('href', '/dcim/cables/c1');
    expect(screen.getByRole('link', { name: /leaf-01/ })).toHaveAttribute('href', '/dcim/switches/d-2');
    expect(screen.getByRole('link', { name: /swp12/ })).toHaveAttribute('href', '/dcim/interfaces/if-2');
  });
});
