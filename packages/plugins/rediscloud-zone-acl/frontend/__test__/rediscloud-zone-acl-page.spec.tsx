// @vitest-environment jsdom
import { type PluginPermissions, PluginPermissionsContext } from '@hydrahost/plugin-sdk/react';
import { unwrapErrorMessage } from '@repo/utils';
import { MutationCache, QueryClient, QueryClientProvider, useMutation } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import { REDISCLOUD_ACTIONS, REDISCLOUD_RESOURCE } from '../../permissions';
import type { LastRun, Run, Status, ZoneAclCredential, ZoneRow } from '../../schemas';

const useStatusQuery = vi.fn();
const useZonesQuery = vi.fn();
const mutateReconcile = vi.fn();
const mutateCancel = vi.fn();
const mutateProvision = vi.fn();
const credentialFetch = vi.fn();
const toastError = vi.fn();

// ts-rest v5 throws every non-2xx response, declared or not, instead of resolving it.
function fakeMutationHook(mockFn: Mock) {
  return (options: object = {}) =>
    useMutation({
      ...options,
      mutationFn: async (args: unknown) => {
        const res = await mockFn(args);
        if (res.status < 200 || res.status >= 300) throw res;
        return res;
      },
    });
}

vi.mock('../client', () => ({
  STATUS_QUERY_KEY: ['rediscloud-zone-acl-status'],
  ZONES_QUERY_KEY: ['rediscloud-zone-acl-zones'],
  tsr: {
    rediscloudZoneAclStatus: { useQuery: (...args: unknown[]) => useStatusQuery(...args) },
    rediscloudZoneAclZones: { useQuery: (...args: unknown[]) => useZonesQuery(...args) },
    rediscloudZoneAclReconcile: { useMutation: (options?: object) => fakeMutationHook(mutateReconcile)(options) },
    rediscloudZoneAclCancel: { useMutation: (options?: object) => fakeMutationHook(mutateCancel)(options) },
    rediscloudZoneAclProvision: { useMutation: (options?: object) => fakeMutationHook(mutateProvision)(options) },
  },
  apiClient: {
    rediscloudZoneAclCredential: (...args: unknown[]) => credentialFetch(...args),
  },
}));

vi.mock('@repo/ui/form/form-select', () => import('./form-select.mock'));

vi.mock('sonner', () => ({ toast: { error: (...args: unknown[]) => toastError(...args), success: vi.fn() } }));

import { RediscloudZoneAclPage } from '../rediscloud-zone-acl-page';

const ZONE_A: ZoneRow = {
  zoneId: '33333333-3333-4333-8333-333333333333',
  zoneName: 'zone-a',
  uuidSuffix: '33333',
  deviceCount: 4,
  ledgerState: 'active',
  hasCredential: true,
  userId: 'u1',
  roleId: 'r1',
  ruleId: 'rule1',
  ledgerUpdatedAt: '2026-11-10T00:00:00.000Z',
  lastError: null,
};
const ZONE_MISSING: ZoneRow = {
  zoneId: '44444444-4444-4444-8444-444444444444',
  zoneName: 'zone-missing',
  uuidSuffix: '44444',
  deviceCount: 0,
  ledgerState: null,
  hasCredential: false,
  userId: null,
  roleId: null,
  ruleId: null,
  ledgerUpdatedAt: null,
  lastError: null,
};
const ZONE_ADOPTED: ZoneRow = {
  zoneId: '55555555-5555-4555-8555-555555555555',
  zoneName: 'zone-adopted',
  uuidSuffix: '55555',
  deviceCount: 2,
  ledgerState: 'active',
  hasCredential: false,
  userId: 'u2',
  roleId: 'r2',
  ruleId: 'rule2',
  ledgerUpdatedAt: '2026-11-09T00:00:00.000Z',
  lastError: null,
};
const ZONE_ERRORED: ZoneRow = {
  zoneId: '66666666-6666-4666-8666-666666666666',
  zoneName: 'zone-errored',
  uuidSuffix: '66666',
  deviceCount: 1,
  ledgerState: 'active',
  hasCredential: true,
  userId: 'u3',
  roleId: 'r3',
  ruleId: 'rule3',
  ledgerUpdatedAt: '2026-11-08T00:00:00.000Z',
  lastError: 'RedisCloud database is not active',
};
const ZONES: ZoneRow[] = [ZONE_A, ZONE_MISSING, ZONE_ADOPTED, ZONE_ERRORED];

const RUNNING: Run = {
  trigger: 'manual',
  zoneId: ZONE_A.zoneId,
  startedAt: '2026-11-14T00:00:00.000Z',
  startedBy: 'ops@example.com',
  phase: 'secret',
  done: 1,
  total: 4,
};

const LAST_RUN: LastRun = {
  trigger: 'scheduled',
  zoneId: null,
  startedAt: '2026-11-13T00:00:00.000Z',
  finishedAt: '2026-11-13T00:05:00.000Z',
  startedBy: null,
  failure: null,
  result: {
    createdZoneIds: ['a'],
    adoptedZoneIds: ['b'],
    deactivatedZoneIds: [],
    ruleUpdatedZoneIds: [],
    mode: 'apply',
    errors: [{ zoneId: ZONE_ERRORED.zoneId, message: ZONE_ERRORED.lastError! }],
    drift: [{ zoneId: 'zone-drifted', kind: 'active_without_user' }],
  },
};

function statusBody(overrides: Partial<Status> = {}): Status {
  return {
    configured: true,
    subscriptionName: 'hydraos',
    databaseName: 'hydraos-acl',
    databaseStatus: 'active',
    databaseStatusError: null,
    running: null,
    cancelRequestedBy: null,
    lastRun: LAST_RUN,
    ...overrides,
  };
}

// Mirrors apps/web main.tsx: the global MutationCache.onError toasts every non-silent mutation failure.
function hostQueryClient(): QueryClient {
  return new QueryClient({
    mutationCache: new MutationCache({
      onError: (error, _variables, _context, mutation) => {
        if (mutation.meta?.silent) return;
        const errorMessage = mutation.meta?.errorMessage;
        toastError(typeof errorMessage === 'string' ? errorMessage : unwrapErrorMessage(error, 'Something went wrong'));
      },
    }),
  });
}

const ALL_KEYS = Object.values(REDISCLOUD_ACTIONS).map((action) => `${REDISCLOUD_RESOURCE}:${action}`);
let grantedKeys: string[] = ALL_KEYS;
let permissionsLoading = false;

function hostPermissions(): PluginPermissions {
  const can = (resource: string, action: string) => grantedKeys.includes(`${resource}:${action}`);
  return {
    can,
    gate: (resource, action) =>
      permissionsLoading
        ? { visible: true, disabled: true }
        : { visible: can(resource, action), disabled: !can(resource, action) },
    isLoading: permissionsLoading,
  };
}

function page(queryClient: QueryClient) {
  return (
    <QueryClientProvider client={queryClient}>
      <PluginPermissionsContext.Provider value={hostPermissions}>
        <RediscloudZoneAclPage pluginId="rediscloud-zone-acl" splat="" />
      </PluginPermissionsContext.Provider>
    </QueryClientProvider>
  );
}

function renderPage(queryClient = hostQueryClient()) {
  return render(page(queryClient));
}

// The last-run error table and the zones table can both name the same zone, so filter
// assertions scope to the zones table (the only one with an "ACL" column) rather than the page.
function zonesTable(): HTMLElement {
  const table = screen.getAllByRole('table').find((candidate) => within(candidate).queryByText('ACL'));
  if (!table) throw new Error('zones table not found');
  return table;
}

beforeEach(() => {
  vi.clearAllMocks();
  grantedKeys = ALL_KEYS;
  permissionsLoading = false;
  useStatusQuery.mockReturnValue({ data: { status: 200, body: statusBody() }, isPending: false });
  useZonesQuery.mockReturnValue({ data: { status: 200, body: { zones: ZONES } }, isPending: false });
  mutateReconcile.mockReturnValue({
    status: 200,
    body: {
      createdZoneIds: [],
      adoptedZoneIds: ['x'],
      deactivatedZoneIds: [],
      ruleUpdatedZoneIds: [],
      mode: 'apply',
      errors: [],
      drift: [],
    },
  });
  mutateCancel.mockReturnValue({ status: 202, body: { message: 'Cancellation requested.' } });
  mutateProvision.mockReturnValue({ status: 202, body: { run: RUNNING } });
});

afterEach(() => {
  cleanup();
});

describe('RediscloudZoneAclPage zone filters', () => {
  it('shows every zone with the default "All zones" filter', () => {
    renderPage();
    const table = zonesTable();

    expect(within(table).getByText('zone-a')).toBeDefined();
    expect(within(table).getByText('zone-missing')).toBeDefined();
    expect(within(table).getByText('zone-adopted')).toBeDefined();
    expect(within(table).getByText('zone-errored')).toBeDefined();
  });

  it('filters to zones that are not provisioned', () => {
    renderPage();

    fireEvent.change(screen.getByLabelText('Show'), { target: { value: 'missing' } });
    const table = zonesTable();

    expect(within(table).getByText('zone-missing')).toBeDefined();
    expect(within(table).queryByText('zone-a')).toBeNull();
    expect(within(table).queryByText('zone-adopted')).toBeNull();
  });

  it('filters to adopted zones with no stored credential', () => {
    renderPage();

    fireEvent.change(screen.getByLabelText('Show'), { target: { value: 'no-credential' } });
    const table = zonesTable();

    expect(within(table).getByText('zone-adopted')).toBeDefined();
    expect(within(table).queryByText('zone-a')).toBeNull();
    expect(within(table).queryByText('zone-missing')).toBeNull();
  });

  it('filters to zones with an error in the last run', () => {
    renderPage();

    fireEvent.change(screen.getByLabelText('Show'), { target: { value: 'errors' } });
    const table = zonesTable();

    expect(within(table).getByText('zone-errored')).toBeDefined();
    expect(within(table).queryByText('zone-a')).toBeNull();
  });
});

describe('RediscloudZoneAclPage zone list', () => {
  it('badges each zone with its uuid suffix', () => {
    renderPage();

    expect(within(zonesTable()).getByText(ZONE_A.uuidSuffix!)).toBeDefined();
  });

  it('shows the hub error instead of an empty list when the zones fetch fails', () => {
    useZonesQuery.mockReturnValue({
      data: undefined,
      isPending: false,
      isError: true,
      error: { status: 500, body: { message: 'Database unavailable' }, headers: new Headers() },
    });
    renderPage();

    expect(screen.getByText('Database unavailable')).toBeDefined();
    expect(screen.queryByText('No zones match.')).toBeNull();
  });

  it('refetches the zones when a run finishes between two status polls', () => {
    const queryClient = hostQueryClient();
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const { rerender } = renderPage(queryClient);

    useStatusQuery.mockReturnValue({
      data: { status: 200, body: statusBody({ lastRun: { ...LAST_RUN, finishedAt: '2026-11-14T00:05:00.000Z' } }) },
      isPending: false,
    });
    rerender(page(queryClient));

    expect(invalidate).toHaveBeenCalledExactlyOnceWith({ queryKey: ['rediscloud-zone-acl-zones'] });
  });

  it('does not refetch the zones when the status first loads', () => {
    useStatusQuery.mockReturnValue({ data: undefined, isPending: true });
    const queryClient = hostQueryClient();
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const { rerender } = renderPage(queryClient);

    useStatusQuery.mockReturnValue({ data: { status: 200, body: statusBody() }, isPending: false });
    rerender(page(queryClient));

    expect(invalidate).not.toHaveBeenCalled();
  });
});

describe('RediscloudZoneAclPage run progress', () => {
  it('renders the phase, progress and started-by of a run in progress', () => {
    useStatusQuery.mockReturnValue({ data: { status: 200, body: statusBody({ running: RUNNING }) }, isPending: false });
    renderPage();

    expect(screen.getByText('Run in progress')).toBeDefined();
    expect(screen.getByText('Writing zone secrets: 1 of 4')).toBeDefined();
    expect(screen.getByText(/Started by ops@example.com/)).toBeDefined();
  });

  it('disables provisioning and the all-zones reconcile while a run is in progress', () => {
    useStatusQuery.mockReturnValue({ data: { status: 200, body: statusBody({ running: RUNNING }) }, isPending: false });
    renderPage();

    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Reconcile all zones' }).disabled).toBe(true);
    expect(screen.getAllByRole<HTMLButtonElement>('button', { name: /^Provision$/ })[0]!.disabled).toBe(true);
  });

  it('disables provisioning while the all-zones reconcile is in flight', async () => {
    mutateReconcile.mockReturnValue(new Promise(() => {}));
    renderPage();

    fireEvent.click(screen.getByRole('button', { name: 'Reconcile all zones' }));

    expect(await screen.findByRole('button', { name: 'Reconciling…' })).toBeDefined();
    for (const button of screen.getAllByRole<HTMLButtonElement>('button', { name: /^Provision$/ })) {
      expect(button.disabled).toBe(true);
    }
  });

  it('disables the all-zones reconcile while a provision request is in flight', async () => {
    mutateProvision.mockReturnValue(new Promise(() => {}));
    renderPage();

    fireEvent.click(screen.getAllByRole('button', { name: /^Provision$/ })[0]!);

    await vi.waitFor(() =>
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Reconcile all zones' }).disabled).toBe(true),
    );
  });

  it('cancels the run in progress', async () => {
    useStatusQuery.mockReturnValue({ data: { status: 200, body: statusBody({ running: RUNNING }) }, isPending: false });
    renderPage();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel run' }));

    await vi.waitFor(() => expect(mutateCancel).toHaveBeenCalledExactlyOnceWith({ body: {} }));
  });

  it('toasts the hub message when there is no run left to cancel', async () => {
    mutateCancel.mockReturnValue({ status: 404, body: { message: 'No RedisCloud zone-ACL run is in progress.' } });
    useStatusQuery.mockReturnValue({ data: { status: 200, body: statusBody({ running: RUNNING }) }, isPending: false });
    renderPage();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel run' }));

    await vi.waitFor(() => expect(toastError).toHaveBeenCalledWith('No RedisCloud zone-ACL run is in progress.'));
  });

  it('shows who cancelled the run and disables the cancel button', () => {
    useStatusQuery.mockReturnValue({
      data: { status: 200, body: statusBody({ running: RUNNING, cancelRequestedBy: 'ops@example.com' }) },
      isPending: false,
    });
    renderPage();

    expect(screen.getByText(/Cancelled by ops@example.com/)).toBeDefined();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Cancelling…' }).disabled).toBe(true);
  });
});

describe('RediscloudZoneAclPage last run summary', () => {
  it('summarizes the last run and lists its per-zone errors', () => {
    renderPage();

    expect(screen.getByText('Created 1, adopted 1, torn down 0, rules updated 0, errors 1, drift 1.')).toBeDefined();
    const errorTable = screen.getAllByRole('table').find((table) => within(table).queryByText('Error'));
    expect(errorTable).toBeDefined();
    expect(within(errorTable!).getByText('zone-errored')).toBeDefined();
    expect(within(errorTable!).getByText('RedisCloud database is not active')).toBeDefined();
  });

  it('lists the drift findings of the last run by zone and kind', () => {
    renderPage();

    const driftTable = screen.getAllByRole('table').find((table) => within(table).queryByText('Drift'));
    expect(driftTable).toBeDefined();
    expect(within(driftTable!).getByText('zone-drifted')).toBeDefined();
    expect(within(driftTable!).getByText('active_without_user')).toBeDefined();
  });

  it('shows no run recorded yet when there is no last run', () => {
    useStatusQuery.mockReturnValue({ data: { status: 200, body: statusBody({ lastRun: null }) }, isPending: false });
    renderPage();

    expect(screen.getByText('No run recorded yet.')).toBeDefined();
  });
});

describe('RediscloudZoneAclPage actions', () => {
  it('reconciles every zone and shows the result', async () => {
    renderPage();

    fireEvent.click(screen.getByRole('button', { name: 'Reconcile all zones' }));

    expect(await screen.findByText('Created 0, adopted 1, torn down 0, rules updated 0, errors 0, drift 0.')).toBeDefined();
    expect(mutateReconcile).toHaveBeenCalledExactlyOnceWith({ body: {} });
  });

  it('shows why the all-zones reconcile failed', async () => {
    mutateReconcile.mockReturnValue({ status: 500, body: { message: 'RedisCloud API unavailable' } });
    renderPage();

    fireEvent.click(screen.getByRole('button', { name: 'Reconcile all zones' }));

    expect(await screen.findByText('RedisCloud API unavailable')).toBeDefined();
  });

  it('provisions a single zone', async () => {
    renderPage();

    const provisionButtons = screen.getAllByRole('button', { name: /^Provision$/ });
    fireEvent.click(provisionButtons[0]!);

    await vi.waitFor(() =>
      expect(mutateProvision).toHaveBeenCalledExactlyOnceWith({ params: { zoneId: ZONE_A.zoneId }, body: {} }),
    );
  });

  it('toasts the hub message when provisioning is refused', async () => {
    mutateProvision.mockReturnValue({
      status: 409,
      body: { message: 'A RedisCloud zone-ACL run is already in progress.' },
    });
    renderPage();

    fireEvent.click(screen.getAllByRole('button', { name: /^Provision$/ })[0]!);

    await vi.waitFor(() =>
      expect(toastError).toHaveBeenCalledWith('A RedisCloud zone-ACL run is already in progress.'),
    );
  });

  it('reveals a zone credential in the dialog', async () => {
    const credential: ZoneAclCredential = {
      zoneId: ZONE_A.zoneId,
      userName: 'spoke-zone-a',
      password: 'super-secret',
      encryptionKey: 'base64enckey==',
    };
    credentialFetch.mockResolvedValue({ status: 200, body: credential });
    renderPage();

    fireEvent.click(screen.getAllByRole('button', { name: /Credential/ })[0]!);

    expect(await screen.findByText('Spoke credential: zone-a')).toBeDefined();
    expect(screen.getByText('spoke-zone-a')).toBeDefined();
    expect(screen.getByText('super-secret')).toBeDefined();
    expect(screen.getByText('base64enckey==')).toBeDefined();
    expect(credentialFetch).toHaveBeenCalledExactlyOnceWith({ params: { zoneId: ZONE_A.zoneId } });
  });

  it('toasts the hub message when the credential reveal is refused', async () => {
    credentialFetch.mockResolvedValue({ status: 404, body: { message: 'Credential not found' } });
    renderPage();

    fireEvent.click(screen.getAllByRole('button', { name: /Credential/ })[0]!);

    await vi.waitFor(() => expect(toastError).toHaveBeenCalledWith('Credential not found'));
    expect(screen.queryByText('Spoke credential: zone-a')).toBeNull();
  });

  it('only offers the credential action to zones that have one stored', () => {
    renderPage();

    expect(screen.getAllByRole('button', { name: /Credential/ })).toHaveLength(2);
  });
});

describe('RediscloudZoneAclPage header and status', () => {
  it('titles the page RedisCloud', () => {
    renderPage();

    expect(screen.getByRole('heading', { level: 1, name: 'RedisCloud' })).toBeDefined();
  });

  it('shows the hub error when the status fetch fails', () => {
    useStatusQuery.mockReturnValue({
      data: undefined,
      isPending: false,
      isError: true,
      error: { status: 403, body: { message: 'This action is restricted to the instance operator' }, headers: new Headers() },
    });
    renderPage();

    expect(screen.getByText('This action is restricted to the instance operator')).toBeDefined();
  });
});

describe('RediscloudZoneAclPage permission gates', () => {
  it('shows a read-only view to a caller with only the status and zone list keys', () => {
    grantedKeys = ['rediscloud:status', 'rediscloud:list-zones'];
    useStatusQuery.mockReturnValue({ data: { status: 200, body: statusBody({ running: RUNNING }) }, isPending: false });
    renderPage();

    expect(within(zonesTable()).getByText('zone-a')).toBeDefined();
    expect(screen.getByText('Run in progress')).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Reconcile all zones' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cancel run' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Provision$/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Credential/ })).toBeNull();
    expect(within(zonesTable()).getAllByRole('columnheader')).toHaveLength(7);
  });

  it('gives a zone with a stored credential both its Provision and Credential actions', () => {
    renderPage();

    const row = within(zonesTable()).getByText('zone-a').closest('tr')!;
    expect(within(row).getByRole('button', { name: /^Provision$/ })).toBeDefined();
    expect(within(row).getByRole('button', { name: /Credential/ })).toBeDefined();
    expect(within(zonesTable()).getAllByRole('columnheader')).toHaveLength(8);
  });

  it('offers reconcile, provision and cancel but not the credential without the reveal key', () => {
    grantedKeys = ALL_KEYS.filter((key) => key !== 'rediscloud:reveal-credential');
    useStatusQuery.mockReturnValue({ data: { status: 200, body: statusBody({ running: RUNNING }) }, isPending: false });
    renderPage();

    expect(screen.getByRole('button', { name: 'Reconcile all zones' })).toBeDefined();
    expect(screen.getByRole('button', { name: 'Cancel run' })).toBeDefined();
    expect(screen.getAllByRole('button', { name: /^Provision$/ })).toHaveLength(ZONES.length);
    expect(screen.queryByRole('button', { name: /Credential/ })).toBeNull();
  });

  it('shows each action disabled while the permissions load', () => {
    permissionsLoading = true;
    renderPage();

    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Reconcile all zones' }).disabled).toBe(true);
    for (const button of screen.getAllByRole<HTMLButtonElement>('button', { name: /^Provision$/ })) {
      expect(button.disabled).toBe(true);
    }
    for (const button of screen.getAllByRole<HTMLButtonElement>('button', { name: /Credential/ })) {
      expect(button.disabled).toBe(true);
    }
  });
});
