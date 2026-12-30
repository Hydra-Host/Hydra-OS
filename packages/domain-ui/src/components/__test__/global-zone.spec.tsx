// The global zone pill on a list built with useServerTable, inside a memory router: entry, removal, a shared link,
// a picker change, lists without a zone, detail-page and zoneId-scoped tables, stale and blocked storage, and the per-org key.
import type { FilterFieldConfig } from '@repo/ui/hooks/use-filters';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  type AnyRouter,
} from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createContext, useContext } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

Element.prototype.scrollIntoView = vi.fn();
HTMLElement.prototype.scrollTo = vi.fn();

import { useServerTable } from '../../hooks/use-server-table';
import { GlobalZonePicker, GlobalZoneProvider, useGlobalZone, type ZoneOption } from '../global-zone';

const KEY = 'hydraos-global-zone';
const ZONES: ZoneOption[] = [
  { id: 'z-b', name: 'ZONE-B' },
  { id: 'z-a', name: 'ZONE-A' },
];
const ZONE_FIELD: FilterFieldConfig = { field: 'zone', label: 'Zone', type: 'enum', options: ['ZONE-A', 'ZONE-B'] };
const STATUS_FIELD: FilterFieldConfig = { field: 'status', label: 'Status', type: 'enum', options: ['up'] };

function List({ fields }: { fields: FilterFieldConfig[] }) {
  const table = useServerTable({ name: 'spec', columns: [], filterFields: fields });
  return (
    <ul>
      {table.activeFilters.map((filter) => (
        <li key={filter.id}>
          {filter.field}:{filter.operator}:{filter.value}
          <button type="button" onClick={() => table.removeFilter(filter.id)}>
            remove {filter.value}
          </button>
        </li>
      ))}
    </ul>
  );
}

function ZoneButtons() {
  const { setZone } = useGlobalZone();
  return (
    <>
      <button type="button" onClick={() => setZone('z-b')}>
        pick ZONE-B
      </button>
      <button type="button" onClick={() => setZone(null)}>
        pick all
      </button>
    </>
  );
}

interface Setup {
  url?: string;
  fields?: FilterFieldConfig[];
  zones?: ZoneOption[] | undefined;
  storageKey?: string;
}

const ShellProps = createContext<{ storageKey: string; zones: ZoneOption[] | undefined }>({
  storageKey: KEY,
  zones: ZONES,
});

function Shell() {
  const { storageKey, zones } = useContext(ShellProps);
  return (
    <GlobalZoneProvider storageKey={storageKey} zones={zones}>
      <GlobalZonePicker />
      <ZoneButtons />
      <Outlet />
    </GlobalZoneProvider>
  );
}

function renderList(setup: Setup = {}) {
  const { url = '/servers', fields = [ZONE_FIELD, STATUS_FIELD], storageKey = KEY } = setup;
  const zones = 'zones' in setup ? setup.zones : ZONES;
  const rootRoute = createRootRoute({ component: Shell });
  const listRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/servers',
    component: () => <List fields={fields} />,
  });
  const detailRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/vrfs/$vrfId',
    component: () => <List fields={fields} />,
  });
  const router: AnyRouter = createRouter({
    routeTree: rootRoute.addChildren([listRoute, detailRoute]),
    history: createMemoryHistory({ initialEntries: [url] }),
  });
  const ui = (props: { storageKey: string; zones: ZoneOption[] | undefined }) => (
    <ShellProps.Provider value={props}>
      <RouterProvider router={router} />
    </ShellProps.Provider>
  );
  const view = render(ui({ storageKey, zones }));
  return {
    filtersParam: () => new URLSearchParams(router.state.location.searchStr).get('filters'),
    rerender: (next: { storageKey?: string; zones?: ZoneOption[] | undefined }) =>
      view.rerender(ui({ storageKey: next.storageKey ?? storageKey, zones: 'zones' in next ? next.zones : zones })),
  };
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('global zone filter', () => {
  it('adds the zone pill when a list is entered and keeps the other filters', async () => {
    localStorage.setItem(KEY, 'z-a');
    const { filtersParam } = renderList({ url: '/servers?filters=status:eq:up' });

    expect(await screen.findByText('zone:eq:ZONE-A')).toBeInTheDocument();
    expect(filtersParam()).toBe('status:eq:up|zone:eq:ZONE-A');
  });

  it('does not add the pill back after the user removes it', async () => {
    localStorage.setItem(KEY, 'z-a');
    const { filtersParam, rerender } = renderList();

    fireEvent.click(await screen.findByRole('button', { name: 'remove ZONE-A' }));
    await waitFor(() => expect(filtersParam()).toBeNull());
    rerender({ zones: [...ZONES] });

    expect(screen.queryByText('zone:eq:ZONE-A')).not.toBeInTheDocument();
    expect(filtersParam()).toBeNull();
  });

  it('keeps the zone of a shared link and leaves the picker alone', async () => {
    localStorage.setItem(KEY, 'z-a');
    const { filtersParam } = renderList({ url: '/servers?filters=zone:eq:ZONE-B' });

    expect(await screen.findByText('zone:eq:ZONE-B')).toBeInTheDocument();
    expect(filtersParam()).toBe('zone:eq:ZONE-B');
    expect(localStorage.getItem(KEY)).toBe('z-a');
  });

  it('replaces the pill when the picker changes and removes it for all zones', async () => {
    localStorage.setItem(KEY, 'z-a');
    const { filtersParam } = renderList();
    await screen.findByText('zone:eq:ZONE-A');

    fireEvent.click(screen.getByRole('button', { name: 'pick ZONE-B' }));
    await waitFor(() => expect(filtersParam()).toBe('zone:eq:ZONE-B'));

    fireEvent.click(screen.getByRole('button', { name: 'pick all' }));
    await waitFor(() => expect(filtersParam()).toBeNull());
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('waits for the zone catalog before it adds the pill', async () => {
    localStorage.setItem(KEY, 'z-a');
    const { filtersParam, rerender } = renderList({ zones: undefined });
    await act(async () => {});
    expect(filtersParam()).toBeNull();

    rerender({ zones: ZONES });

    await waitFor(() => expect(filtersParam()).toBe('zone:eq:ZONE-A'));
  });

  it('ignores a list without a zone field', async () => {
    localStorage.setItem(KEY, 'z-a');
    const { filtersParam } = renderList({ fields: [STATUS_FIELD] });
    await act(async () => {});

    expect(filtersParam()).toBeNull();
  });

  it('ignores a table inside a detail page', async () => {
    localStorage.setItem(KEY, 'z-a');
    const { filtersParam } = renderList({ url: '/vrfs/vrf-1' });
    await act(async () => {});

    expect(filtersParam()).toBeNull();
  });

  it('ignores a list scoped to a zone by a zoneId search param', async () => {
    localStorage.setItem(KEY, 'z-a');
    const { filtersParam } = renderList({ url: '/servers?zoneId=z-b' });
    await act(async () => {});

    expect(filtersParam()).toBeNull();
  });

  it('falls back to all zones and clears the key when the stored zone is gone', async () => {
    localStorage.setItem(KEY, 'z-deleted');
    const { filtersParam } = renderList();

    await waitFor(() => expect(localStorage.getItem(KEY)).toBeNull());
    expect(filtersParam()).toBeNull();
  });

  it('reads the zone of the new key when the key changes', async () => {
    localStorage.setItem(`${KEY}:org-a`, 'z-a');
    const { filtersParam, rerender } = renderList({ storageKey: `${KEY}:org-a` });
    await waitFor(() => expect(filtersParam()).toBe('zone:eq:ZONE-A'));

    rerender({ storageKey: `${KEY}:org-b` });

    await waitFor(() => expect(filtersParam()).toBeNull());
    expect(localStorage.getItem(`${KEY}:org-a`)).toBe('z-a');
  });

  it('treats blocked storage as all zones', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError');
    });
    const { filtersParam } = renderList();
    await act(async () => {});
    expect(filtersParam()).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'pick ZONE-B' }));

    await waitFor(() => expect(filtersParam()).toBe('zone:eq:ZONE-B'));
  });
});

describe('GlobalZonePicker', () => {
  it('shows all zones when nothing is stored', async () => {
    renderList();

    expect(await screen.findByRole('combobox', { name: 'Zone' })).toHaveTextContent('All zones');
  });

  it('shows the stored zone by name', async () => {
    localStorage.setItem(KEY, 'z-b');
    renderList();

    expect(await screen.findByRole('combobox', { name: 'Zone' })).toHaveTextContent('[z-b] ZONE-B');
  });

  const VERIZON: ZoneOption[] = [
    { id: 'dcdcdcdc-0000-4000-8000-000000078b0c', name: 'Verizon DC Roswell' },
    { id: 'dcdcdcdc-0000-4000-8000-0000000a1b2c', name: 'Verizon DC Richmond' },
    { id: 'dcdcdcdc-0000-4000-8000-0000000fffff', name: 'Milan' },
  ];

  async function openPicker() {
    fireEvent.click(await screen.findByRole('combobox', { name: 'Zone' }));
    return screen.findByPlaceholderText('Search name or suffix');
  }

  const optionTexts = () => screen.queryAllByRole('option').map((option) => option.textContent);

  it('lists each zone by name with its suffix', async () => {
    renderList({ zones: VERIZON });
    await openPicker();

    expect(optionTexts()).toEqual([
      'All zones',
      '[fffff] Milan',
      '[a1b2c] Verizon DC Richmond',
      '[78b0c] Verizon DC Roswell',
    ]);
  });

  it('prefers a stored uuidSuffix over the id tail', async () => {
    renderList({
      zones: [{ id: 'dcdcdcdc-0000-4000-8000-000000078b0c', name: 'Verizon DC Roswell', uuidSuffix: 'ab12c' }],
    });
    await openPicker();

    expect(optionTexts()).toEqual(['All zones', '[ab12c] Verizon DC Roswell']);
  });

  it.each([
    ['suffix', '78B0C', ['[78b0c] Verizon DC Roswell']],
    ['words of the name', 'verizon ros', ['[78b0c] Verizon DC Roswell']],
    ['part of the name, not the zone id', 'dc', ['[a1b2c] Verizon DC Richmond', '[78b0c] Verizon DC Roswell']],
    ['no zone', 'zzz', []],
  ])('filters by %s', async (_case, search, expected) => {
    renderList({ zones: VERIZON });
    fireEvent.change(await openPicker(), { target: { value: search } });

    await waitFor(() => expect(optionTexts()).toEqual(expected));
  });

  it('sets the picked zone, keeps it when picked again, and clears it with all zones', async () => {
    const { filtersParam } = renderList();

    await openPicker();
    fireEvent.click(screen.getByRole('option', { name: /ZONE-B/ }));
    await waitFor(() => expect(filtersParam()).toBe('zone:eq:ZONE-B'));
    expect(localStorage.getItem(KEY)).toBe('z-b');

    await openPicker();
    fireEvent.click(screen.getByRole('option', { name: /ZONE-B/ }));
    expect(localStorage.getItem(KEY)).toBe('z-b');

    await openPicker();
    fireEvent.click(screen.getByRole('option', { name: 'All zones' }));
    await waitFor(() => expect(filtersParam()).toBeNull());
    expect(localStorage.getItem(KEY)).toBeNull();
  });
});
