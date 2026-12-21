import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { FilterFieldConfig } from '../../hooks/use-filters';
import { useFilters } from '../../hooks/use-filters';
import { FilterBuilder } from '../filter-builder';

window.scrollTo = vi.fn();
Element.prototype.scrollIntoView = vi.fn();

const fields: FilterFieldConfig[] = [
  { field: 'status', label: 'Status', type: 'enum', options: ['ACTIVE', 'RESERVED'] },
  { field: 'zone', label: 'Zone', type: 'enum', options: ['sim-zone', 'sim-zone-maintenance'] },
  { field: 'vrf', label: 'VRF', type: 'enum', options: ['sim-vrf'] },
  { field: 'owner', label: 'Owner', type: 'string', options: ['__none__'], optionLabels: { __none__: 'No owner' } },
  { field: 'organizationId', label: 'Organization ID', type: 'string', hidden: true },
];

function Bar() {
  const { activeFilters, addFilter, removeFilter, clearFilters } = useFilters({ fields });
  return (
    <FilterBuilder
      fields={fields}
      activeFilters={activeFilters}
      onAdd={addFilter}
      onRemove={removeFilter}
      onClear={clearFilters}
    />
  );
}

async function renderTwoPills(filters = 'status:eq:RESERVED|zone:eq:sim-zone-maintenance') {
  const history = createMemoryHistory({ initialEntries: [`/?filters=${filters}`] });
  const router = createRouter({ routeTree: createRootRoute({ component: Bar }), history });
  render(<RouterProvider router={router} />);
  await screen.findAllByRole('button', { name: 'Change value from RESERVED' });
  return () => new URLSearchParams(router.state.location.searchStr).get('filters');
}

function pick(label: string | RegExp) {
  fireEvent.click(screen.getByRole('button', { name: label }));
}

describe('FilterBuilder with useFilters: editing a pill segment replaces that pill', () => {
  it('value edit replaces the edited pill', async () => {
    const filtersParam = await renderTwoPills();
    pick('Change value from RESERVED');
    pick('ACTIVE');

    await waitFor(() => expect(filtersParam()).toBe('zone:eq:sim-zone-maintenance|status:eq:ACTIVE'));
    expect(screen.getAllByRole('option')).toHaveLength(2);
  });

  it('operator edit replaces the edited pill', async () => {
    const filtersParam = await renderTwoPills();
    const zonePill = screen.getByRole('option', { name: /^Zone/ });
    fireEvent.click(within(zonePill).getByRole('button', { name: 'Change operator from equals' }));
    pick(/not equals/);
    pick('sim-zone');

    await waitFor(() => expect(filtersParam()).toBe('status:eq:RESERVED|zone:neq:sim-zone'));
    expect(screen.getAllByRole('option')).toHaveLength(2);
  });

  it('field edit replaces the edited pill', async () => {
    const filtersParam = await renderTwoPills();
    pick('Change field from Status');
    pick(/^VRF/);
    pick('sim-vrf');

    await waitFor(() => expect(filtersParam()).toBe('zone:eq:sim-zone-maintenance|vrf:eq:sim-vrf'));
    expect(screen.getAllByRole('option')).toHaveLength(2);
  });
});

describe('FilterBuilder with useFilters: identical pills', () => {
  it('removing one of two identical pills leaves the other', async () => {
    const filtersParam = await renderTwoPills('status:eq:RESERVED|status:eq:RESERVED');
    const [first] = screen.getAllByRole('button', { name: 'Remove Status filter' });
    fireEvent.click(first!);

    await waitFor(() => expect(filtersParam()).toBe('status:eq:RESERVED'));
    expect(screen.getAllByRole('option', { name: 'Status = RESERVED' })).toHaveLength(1);
  });

  it('editing one of two identical pills leaves the other', async () => {
    const filtersParam = await renderTwoPills('status:eq:RESERVED|status:eq:RESERVED');
    const [first] = screen.getAllByRole('button', { name: 'Change value from RESERVED' });
    fireEvent.click(first!);
    pick('ACTIVE');

    await waitFor(() => expect(filtersParam()).toBe('status:eq:RESERVED|status:eq:ACTIVE'));
    expect(screen.getAllByRole('option')).toHaveLength(2);
  });
});

describe('FilterBuilder with useFilters: a hidden field', () => {
  it('renders the pill a link put in the url but is not offered in the field menu', async () => {
    await renderTwoPills('status:eq:RESERVED|organizationId:eq:org-1');
    screen.getByRole('option', { name: /^Organization ID/ });

    pick('Change field from Status');

    screen.getByRole('button', { name: /^VRF/ });
    expect(screen.queryByRole('button', { name: /^Organization ID/ })).toBeNull();

    fireEvent.change(screen.getByPlaceholderText('Search fields...'), { target: { value: 'nomatch' } });
    screen.getByText('0/4');
  });
});

describe('FilterBuilder with useFilters: labelled options', () => {
  it('shows the label on the pill and in the option list while the url keeps the value', async () => {
    const filtersParam = await renderTwoPills('status:eq:RESERVED|owner:eq:__none__');
    screen.getByRole('option', { name: 'Owner = No owner' });
    expect(screen.queryByText('__none__')).toBeNull();

    pick('Change value from No owner');
    pick('No owner');

    await waitFor(() => expect(filtersParam()).toBe('status:eq:RESERVED|owner:eq:__none__'));
    screen.getByRole('option', { name: 'Owner = No owner' });
  });

  it('offers no labelled option for the contains operator', async () => {
    await renderTwoPills('status:neq:RESERVED|owner:eq:__none__');

    pick('Change operator from equals');
    pick(/contains/);

    screen.getByPlaceholderText('Type a owner value...');
    expect(screen.queryByRole('button', { name: 'No owner' })).toBeNull();
  });

  it('shows an unlabelled value as stored, prototype keys included', async () => {
    await renderTwoPills('status:eq:RESERVED|owner:eq:constructor');

    screen.getByRole('option', { name: 'Owner = constructor' });
    screen.getByRole('option', { name: 'Status = RESERVED' });
  });
});
