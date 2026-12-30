import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  linkOptions,
  RouterProvider,
} from '@tanstack/react-router';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Server } from 'lucide-react';
import { describe, expect, it, vi } from 'vitest';

import { Badge } from '../badge';
import { DetailSection, SummaryRow } from '../detail-section';
import { createEntityPanel, definePanel } from '../entity-panel';

window.scrollTo = vi.fn();

interface Rack {
  id: string;
  name: string;
  status: string;
  height: number;
}

const racks: Record<string, Rack> = {
  'r-1': { id: 'r-1', name: 'R12', status: 'Active', height: 42 },
};

const rackPanel = definePanel<Rack>(Server, {
  useItem: (id) => ({ item: racks[id] ?? null, isPending: id === 'loading' }),
  title: (rack) => rack.name,
  status: (rack) => <Badge>{rack.status}</Badge>,
  counts: () => [
    { label: 'Devices', value: 38 },
    { label: 'Cables', value: 112 },
  ],
  sections: (rack) => (
    <DetailSection icon={() => null} title="Details">
      <SummaryRow label="Height">{`${rack.height}U`}</SummaryRow>
    </DetailSection>
  ),
  actions: (_rack, panel) => (
    <>
      <button type="button">Edit</button>
      <button type="button" onClick={panel.onClose}>
        Remove
      </button>
    </>
  ),
  fullPage: (rack) => linkOptions({ to: '/dcim/racks/$rackId', params: { rackId: rack.id } }),
});

const zonePanel = definePanel<Rack>(Server, {
  useItem: (id) => ({ item: racks[id] ?? null, isPending: false }),
  title: (rack) => rack.name,
  sections: () => null,
});

const EntityPanel = createEntityPanel<'rack' | 'zone' | 'cable'>({ rack: rackPanel, zone: zonePanel });

function renderPanel(props: Partial<Parameters<typeof EntityPanel>[0]>) {
  const onClose = vi.fn();
  const onStep = vi.fn();
  const rootRoute = createRootRoute({
    component: () => <EntityPanel kind="rack" id="r-1" onClose={onClose} onStep={onStep} {...props} />,
  });
  const router = createRouter({ routeTree: rootRoute, history: createMemoryHistory({ initialEntries: ['/'] }) });
  render(<RouterProvider router={router} />);
  return { onClose, onStep };
}

describe('EntityPanel', () => {
  it('renders header, counts, sections, actions and the full page link', async () => {
    renderPanel({});

    expect(await screen.findByText('R12')).toBeInTheDocument();
    expect(screen.getByText('Active')).toBeInTheDocument();
    expect(screen.getByText(/Devices/)).toHaveTextContent('Devices 38·Cables 112');
    expect(screen.getByText('42U')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /open full page/i })).toHaveAttribute('href', '/dcim/racks/r-1');
  });

  it('hands the close callback to the actions', async () => {
    const { onClose } = renderPanel({});

    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows the skeleton while loading and a fallback when the item is missing', async () => {
    renderPanel({ id: 'loading' });
    await waitFor(() => expect(screen.getByRole('dialog')).toBeInTheDocument());
    expect(screen.queryByText('R12')).toBeNull();

    renderPanel({ id: 'nope' });
    expect(await screen.findByText('Not found.')).toBeInTheDocument();
  });

  it('steps with the arrow keys and closes on Escape', async () => {
    const { onClose, onStep } = renderPanel({});
    const dialog = await screen.findByRole('dialog');

    fireEvent.keyDown(dialog, { key: 'ArrowDown' });
    fireEvent.keyDown(dialog, { key: 'ArrowUp' });
    expect(onStep.mock.calls).toEqual([[1], [-1]]);

    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('renders nothing for a kind without a registry entry', () => {
    renderPanel({ kind: 'cable' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('leaves out the full page link for a kind without one', async () => {
    renderPanel({ kind: 'zone' });

    expect(await screen.findByText('R12')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Close' }).length).toBeGreaterThan(0);
    expect(screen.queryByRole('link', { name: /open full page/i })).toBeNull();
  });
});
