import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LedgerRow, NetbirdZoneSummary, PlanResult, ReconcileAllResult, ReconcileResult } from '../../schemas';
import { client } from '../api';
import { NetbirdZoneAccessPage, zoneOptionLabel } from '../netbird-zone-access-page';
import { summarizeReconcileAll } from '../reconcile-all-card';
import { describeReconcile } from '../zone-topology-card';

vi.mock('../api', () => ({
  client: {
    netbirdListZones: vi.fn(),
    netbirdListGrants: vi.fn(),
    netbirdListLedger: vi.fn(),
    netbirdPlanZone: vi.fn(),
    netbirdReconcileZone: vi.fn(),
    netbirdReconcileAllZones: vi.fn(),
    netbirdRequestGrant: vi.fn(),
  },
}));

vi.mock('@repo/ui/form/form-select', () => import('./form-select.mock'));

const ZONE_A = '33333333-3333-4333-8333-333333333333';
const ZONE_GONE = '44444444-4444-4444-8444-444444444444';
const ACTIVE_ZONE: NetbirdZoneSummary = { id: ZONE_A, name: 'zone-a', organizationName: 'Tenant', deletedAt: null };
const ZONES: NetbirdZoneSummary[] = [
  ACTIVE_ZONE,
  { id: ZONE_GONE, name: 'zone-gone', organizationName: null, deletedAt: new Date('2026-11-01T00:00:00Z') },
];
const LEDGER: LedgerRow[] = [
  {
    id: '55555555-5555-4555-8555-555555555555',
    zoneId: ZONE_A,
    kind: 'zoneGroup',
    externalId: 'grp-zone-a',
    createdAt: new Date('2026-11-01T00:00:00Z'),
    updatedAt: new Date('2026-11-02T00:00:00Z'),
  },
];
const RESULT: ReconcileResult = {
  zoneId: ZONE_A,
  createdKinds: ['network'],
  updatedKinds: ['zoneGroup'],
  deletedKinds: [],
  tornDown: false,
};
const PLAN: PlanResult = {
  ...RESULT,
  plan: [{ op: 'create', target: 'network', name: 'Brokkr Zone (a1b2c3) - zone-a' }],
};
const PASS: ReconcileAllResult = {
  mode: 'apply',
  results: [RESULT, { ...RESULT, zoneId: ZONE_GONE, tornDown: true }],
  errors: [],
  deferredZoneIds: [ZONE_GONE],
  stuckZoneIds: [],
  unknownZoneIds: [],
};

const headers = new Headers();

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(client.netbirdListZones).mockResolvedValue({ status: 200, body: ZONES, headers });
  vi.mocked(client.netbirdListGrants).mockResolvedValue({
    status: 200,
    body: [
      {
        id: '66666666-6666-4666-8666-666666666666',
        zoneId: ZONE_A,
        requestedBy: 'user-2',
        requestedByEmail: 'ops@example.com',
        groupId: 'grp',
        policyId: 'pol',
        setupKeyId: 'sk',
        createdAt: new Date('2026-11-01T00:00:00Z'),
        expiresAt: new Date('2099-01-01T00:00:00Z'),
        revokedAt: null,
      },
    ],
    headers,
  });
  vi.mocked(client.netbirdListLedger).mockResolvedValue({ status: 200, body: LEDGER, headers });
  vi.mocked(client.netbirdPlanZone).mockResolvedValue({ status: 200, body: PLAN, headers });
  vi.mocked(client.netbirdReconcileZone).mockResolvedValue({ status: 200, body: RESULT, headers });
  vi.mocked(client.netbirdReconcileAllZones).mockResolvedValue({ status: 200, body: PASS, headers });
});

afterEach(() => {
  cleanup();
});

async function selectZone(zoneId: string) {
  render(<NetbirdZoneAccessPage pluginId="netbird-zone-access" splat="" organizationId="org-1" />);
  await screen.findByRole('option', { name: zoneOptionLabel(ACTIVE_ZONE) });
  fireEvent.change(screen.getByLabelText('Zone'), { target: { value: zoneId } });
}

describe('NetbirdZoneAccessPage', () => {
  it('offers every zone in the picker with its organization, and marks a soft-deleted one', async () => {
    render(<NetbirdZoneAccessPage pluginId="netbird-zone-access" splat="" organizationId="org-1" />);

    expect(await screen.findByRole('option', { name: `zone-a · Tenant · ${ZONE_A}` })).toBeDefined();
    expect(screen.getByRole('option', { name: `zone-gone · no organization · ${ZONE_GONE} · deleted` })).toBeDefined();
  });

  it('shows the hub message when the zone list is refused', async () => {
    vi.mocked(client.netbirdListZones).mockResolvedValue({
      status: 403,
      body: { message: 'This action is restricted to the instance operator' },
      headers,
    });
    render(<NetbirdZoneAccessPage pluginId="netbird-zone-access" splat="" organizationId="org-1" />);

    expect(await screen.findByText('This action is restricted to the instance operator')).toBeDefined();
  });

  it('lists the active grants of every zone under the zone name', async () => {
    render(<NetbirdZoneAccessPage pluginId="netbird-zone-access" splat="" organizationId="org-1" />);

    const table = await screen.findByRole('table');

    expect(within(table).getByText('ops@example.com')).toBeDefined();
    expect(within(table).getByText('zone-a')).toBeDefined();
  });

  it('loads the ledger of the selected zone', async () => {
    await selectZone(ZONE_A);

    expect(await screen.findByText('grp-zone-a')).toBeDefined();
    expect(client.netbirdListLedger).toHaveBeenCalledWith({ params: { zoneId: ZONE_A } });
  });

  it('plans the selected zone and lists every write the reconcile would send', async () => {
    await selectZone(ZONE_A);
    await screen.findByText('grp-zone-a');

    fireEvent.click(screen.getByRole('button', { name: 'Plan' }));

    expect(await screen.findByText('Brokkr Zone (a1b2c3) - zone-a')).toBeDefined();
    expect(client.netbirdPlanZone).toHaveBeenCalledExactlyOnceWith({ params: { zoneId: ZONE_A } });
    expect(client.netbirdReconcileZone).not.toHaveBeenCalled();
  });

  it('reconciles the selected zone, reports the kinds and reloads its ledger', async () => {
    await selectZone(ZONE_A);
    await screen.findByText('grp-zone-a');

    fireEvent.click(screen.getByRole('button', { name: 'Reconcile zone' }));

    expect(await screen.findByText(describeReconcile(RESULT))).toBeDefined();
    expect(client.netbirdReconcileZone).toHaveBeenCalledExactlyOnceWith({ params: { zoneId: ZONE_A }, body: {} });
    await waitFor(() => expect(client.netbirdListLedger).toHaveBeenCalledTimes(2));
  });

  it('shows the writes of a reconcile the hub only planned', async () => {
    vi.mocked(client.netbirdReconcileZone).mockResolvedValue({ status: 200, body: PLAN, headers });
    await selectZone(ZONE_A);
    await screen.findByText('grp-zone-a');

    fireEvent.click(screen.getByRole('button', { name: 'Reconcile zone' }));

    expect(await screen.findByText(describeReconcile(PLAN))).toBeDefined();
    expect(screen.getByText('Brokkr Zone (a1b2c3) - zone-a')).toBeDefined();
  });

  it('offers to tear down a soft-deleted zone and no grant request for it', async () => {
    await selectZone(ZONE_GONE);

    expect(await screen.findByRole('button', { name: 'Tear down zone' })).toBeDefined();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Request grant' }).disabled).toBe(true);
  });

  it('reconciles every zone and summarizes the pass', async () => {
    render(<NetbirdZoneAccessPage pluginId="netbird-zone-access" splat="" organizationId="org-1" />);

    fireEvent.click(screen.getByRole('button', { name: 'Reconcile all zones' }));

    expect(await screen.findByText(summarizeReconcileAll(PASS))).toBeDefined();
    expect(client.netbirdReconcileAllZones).toHaveBeenCalledExactlyOnceWith({ body: {} });
  });
});

describe('messages', () => {
  it('summarizes a pass by reconciled, torn-down and deferred zones', () => {
    expect(summarizeReconcileAll(PASS)).toBe(
      'Reconciled 1 zones, tore down 1, 0 errors. 1 teardowns left for the next pass.',
    );
  });

  it('says a pass in plan mode sent nothing', () => {
    expect(summarizeReconcileAll({ ...PASS, mode: 'plan' })).toBe(
      'Plan mode, nothing sent to NetBird: planned 1 zones and 1 teardowns, 0 errors. 1 teardowns left for the next pass.',
    );
  });

  it('says a reconcile in plan mode sent nothing', () => {
    expect(describeReconcile(PLAN)).toBe('Plan mode: the reconcile sent nothing to NetBird. The plan lists its writes.');
  });

  it('describes a teardown that removed nothing', () => {
    expect(describeReconcile({ ...RESULT, createdKinds: [], updatedKinds: [], tornDown: true })).toBe(
      'The zone is soft-deleted or pending approval and the teardown removed nothing. A delete that failed keeps its ledger row, and the hub log names it.',
    );
  });
});
