// proves a progress-row action the hub refuses (okBody throws the response whole) toasts the hub's message and
// still refetches progress, instead of escaping the click handler as an unhandled rejection.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CommissioningProgressItem, ScannedDevice } from '@repo/api-client';

const { toast } = vi.hoisted(() => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }),
}));
vi.mock('sonner', () => ({ toast }));

import { DiagnosticsApiProvider, type DiagnosticsApi } from '../../../hooks/use-diagnostics-api';
import { CommissionPage } from '../commission-page';
import { EMPTY_CREDS } from '../model';
import type { CommissionSearch } from '../search';
import { fakeCommissioningApi, withCommissioningApi } from './fake-commissioning-api';

const ZONE = 'zone-1';
const item: CommissioningProgressItem = {
  deviceId: 'dev-1',
  bmcMac: '52:54:00:AA:BB:CC',
  bmcIp: '10.99.1.31',
  nicMac: null,
  nicIp: null,
  serial: null,
  deviceStatus: 'PLANNED',
  zoneId: ZONE,
  zoneOnline: true,
  lifecycleFailed: false,
  lifecycleQualified: false,
  sagaSteps: [],
  cancelledAttempts: 0,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

const refuse = () => Promise.reject(new Error('not used here'));
const diagnostics: DiagnosticsApi = {
  bootTrail: refuse,
  bootReadiness: refuse,
  healthSummary: refuse,
  listHealthChecks: refuse,
  requestHealthCheck: refuse,
  listDeviceTokens: refuse,
  listJobs: async () => ({ data: [], meta: { page: 1, pageSize: 20, totalItems: 0, totalPages: 0 } }),
  jobEvents: refuse,
  jobLogsPage: refuse,
  solLogsPage: refuse,
  gates: { isLoading: false, can: () => true },
  hrefs: {
    jobs: () => '',
    diagnostics: () => '',
    health: () => '',
    prefix: () => null,
    zone: () => null,
    server: (deviceId) => `/servers/${deviceId}`,
    zoneCommission: () => null,
  },
};

function renderPage(
  api: ReturnType<typeof fakeCommissioningApi>,
  setSearch: (patch: object) => void = () => undefined,
  search: CommissionSearch = {},
) {
  const Api = withCommissioningApi(api);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <DiagnosticsApiProvider api={diagnostics}>
        <Api>{children}</Api>
      </DiagnosticsApiProvider>
    </QueryClientProvider>
  );
  render(<CommissionPage zoneId={ZONE} search={search} setSearch={setSearch} />, { wrapper });
  return queryClient;
}

const device: ScannedDevice = {
  id: null,
  bmcMac: '3C:EC:EF:AA:BB:CC',
  bmcIp: '10.99.1.40',
  nicMac: '3C:EC:EF:AA:BB:DD',
  nicIp: '',
  hasIpmi: true,
  hasRedfish: true,
  serial: 'S1',
  boardSerial: '',
  chassisSerial: '',
  manufacturer: '',
  enriched: true,
  enrichmentRead: 'ok',
  commissioningStatus: 'Detected',
};

describe('CommissionPage progress actions', () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    localStorage.clear();
    sessionStorage.clear();
  });

  it('toasts a refused cancel and refetches progress', async () => {
    const progress = vi.fn(async () => ({ success: true, data: [item] }));
    const cancel = vi.fn(() => Promise.reject({ status: 409, body: { message: 'Device is not in a failed state' } }));
    const api = fakeCommissioningApi({ managementSubnets: async () => ({ subnets: [] }), progress, cancel });

    renderPage(api);
    fireEvent.click(await screen.findByRole('button', { name: /^Cancel commissioning of/ }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Device is not in a failed state'));
    await waitFor(() => expect(progress.mock.calls.length).toBeGreaterThan(1));
  });

  it('stays on the page when a commissioned device is acknowledged and offers the server in the toast', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const acknowledge = vi.fn(async () => ({ success: true, message: 'Acknowledged' }));
    const api = fakeCommissioningApi({
      managementSubnets: async () => ({ subnets: [] }),
      progress: async () => ({ success: true, data: [{ ...item, lifecycleQualified: true }] }),
      acknowledge,
    });

    renderPage(api);
    fireEvent.click(await screen.findByRole('button', { name: /^Acknowledge/ }));

    expect(screen.queryByRole('button', { name: /^Acknowledge/ })).not.toBeInTheDocument();
    await waitFor(() => expect(acknowledge).toHaveBeenCalledWith(ZONE, 'dev-1'));
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Acknowledged', {
        action: { label: 'Open server', onClick: expect.any(Function) },
      }),
    );
    expect(open).not.toHaveBeenCalled();
    toast.success.mock.calls[0][1].action.onClick();
    expect(open).toHaveBeenCalledWith('/servers/dev-1', '_blank', 'noopener');
  });

  it('brings the row back when the hub refuses the acknowledge', async () => {
    const api = fakeCommissioningApi({
      managementSubnets: async () => ({ subnets: [] }),
      progress: async () => ({ success: true, data: [{ ...item, lifecycleQualified: true }] }),
      acknowledge: async () => ({ success: false, message: 'Not qualified' }),
    });

    renderPage(api);
    fireEvent.click(await screen.findByRole('button', { name: /^Acknowledge/ }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Not qualified'));
    expect(await screen.findByRole('button', { name: /^Acknowledge/ })).toBeInTheDocument();
  });

  it('keeps a commissioned device on its row until the hub reports its progress', async () => {
    localStorage.setItem(`commissioning:scans:${ZONE}`, JSON.stringify([device]));
    localStorage.setItem(`commissioning:validated:${ZONE}`, JSON.stringify({ [device.bmcIp]: item.createdAt }));
    sessionStorage.setItem(
      `commissioning:creds:${ZONE}`,
      JSON.stringify({ [device.bmcIp]: { ...EMPTY_CREDS, bmcUsername: 'root', bmcPassword: 'pw' } }),
    );
    const api = fakeCommissioningApi({
      managementSubnets: async () => ({ subnets: [] }),
      progress: async () => ({ success: true, data: [] }),
      commission: async () => ({
        success: true,
        message: 'Commissioning started',
        deviceIds: ['dev-2'],
        processedDevices: 1,
        createdCount: 1,
        failedCount: 0,
      }),
    });

    renderPage(api);
    fireEvent.click(await screen.findByRole('button', { name: 'Commission 10.99.1.40' }));

    expect(await screen.findByRole('button', { name: 'Commissioning… 10.99.1.40' })).toBeDisabled();
    expect(screen.getByRole('link', { name: '10.99.1.40' })).toBeInTheDocument();
  });

  it('turns a commissioned device into its progress row, and back into a scanned one when that is cancelled', async () => {
    localStorage.setItem(`commissioning:scans:${ZONE}`, JSON.stringify([device]));
    localStorage.setItem(`commissioning:validated:${ZONE}`, JSON.stringify({ [device.bmcIp]: item.createdAt }));
    sessionStorage.setItem(
      `commissioning:creds:${ZONE}`,
      JSON.stringify({ [device.bmcIp]: { ...EMPTY_CREDS, bmcUsername: 'root', bmcPassword: 'pw' } }),
    );
    let reported = false;
    const api = fakeCommissioningApi({
      managementSubnets: async () => ({ subnets: [] }),
      progress: async () => ({
        success: true,
        data: reported ? [{ ...item, deviceId: 'dev-2', bmcMac: device.bmcMac, bmcIp: device.bmcIp }] : [],
      }),
      commission: async () => {
        reported = true;
        return {
          success: true,
          message: 'Commissioning started',
          deviceIds: ['dev-2'],
          processedDevices: 1,
          createdCount: 1,
          failedCount: 0,
        };
      },
      cancel: async () => {
        reported = false;
        return { success: true, message: 'Cancelled' };
      },
    });

    renderPage(api);
    fireEvent.click(await screen.findByRole('button', { name: 'Commission 10.99.1.40' }));
    fireEvent.click(await screen.findByRole('button', { name: /^Cancel commissioning of/ }));

    expect(await screen.findByRole('button', { name: 'Commission 10.99.1.40' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: /^Cancel commissioning of/ })).not.toBeInTheDocument();
  });

  it('clears the pending mark when the progress poll reports the device before the commission call answers', async () => {
    localStorage.setItem(`commissioning:scans:${ZONE}`, JSON.stringify([device]));
    localStorage.setItem(`commissioning:validated:${ZONE}`, JSON.stringify({ [device.bmcIp]: item.createdAt }));
    sessionStorage.setItem(
      `commissioning:creds:${ZONE}`,
      JSON.stringify({ [device.bmcIp]: { ...EMPTY_CREDS, bmcUsername: 'root', bmcPassword: 'pw' } }),
    );
    let reported = false;
    let refetch: () => Promise<void> = () => Promise.resolve();
    const api = fakeCommissioningApi({
      managementSubnets: async () => ({ subnets: [] }),
      progress: async () => ({
        success: true,
        data: reported ? [{ ...item, deviceId: 'dev-2', bmcMac: device.bmcMac, bmcIp: device.bmcIp }] : [],
      }),
      commission: async () => {
        reported = true;
        await refetch();
        await screen.findByRole('button', { name: /^Cancel commissioning of/ });
        return {
          success: true,
          message: 'Commissioning started',
          deviceIds: ['dev-2'],
          processedDevices: 1,
          createdCount: 1,
          failedCount: 0,
        };
      },
      cancel: async () => {
        reported = false;
        return { success: true, message: 'Cancelled' };
      },
    });

    const queryClient = renderPage(api);
    refetch = () => queryClient.refetchQueries();
    fireEvent.click(await screen.findByRole('button', { name: 'Commission 10.99.1.40' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Commissioning started'));
    fireEvent.click(await screen.findByRole('button', { name: /^Cancel commissioning of/ }));

    expect(await screen.findByRole('button', { name: 'Commission 10.99.1.40' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Commissioning… 10.99.1.40' })).not.toBeInTheDocument();
  });

  it('fills a detected server from pasted spreadsheet rows and says how many it filled', async () => {
    localStorage.setItem(`commissioning:scans:${ZONE}`, JSON.stringify([device]));
    const api = fakeCommissioningApi({
      managementSubnets: async () => ({ subnets: [] }),
      progress: async () => ({ success: true, data: [] }),
    });

    renderPage(api);
    fireEvent.click(await screen.findByRole('button', { name: 'Paste Spreadsheet' }));
    fireEvent.change(screen.getByLabelText('Spreadsheet rows'), {
      target: { value: 'BMC IP\tUsername\tPassword\n10.99.1.40\troot\tpw' },
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Fill 1 server' }));

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Filled details for 1 server from the pasted rows'));
    expect(await screen.findByRole('button', { name: 'Change BMC credentials for 10.99.1.40' })).toBeInTheDocument();
  });

  it('keeps the other servers ready to commission while one commission call is open', async () => {
    const other = { ...device, bmcMac: '3C:EC:EF:AA:BB:EE', bmcIp: '10.99.1.41', nicMac: '', serial: 'S2' };
    const creds = { ...EMPTY_CREDS, bmcUsername: 'root', bmcPassword: 'pw' };
    localStorage.setItem(`commissioning:scans:${ZONE}`, JSON.stringify([device, other]));
    localStorage.setItem(
      `commissioning:validated:${ZONE}`,
      JSON.stringify({ [device.bmcIp]: item.createdAt, [other.bmcIp]: item.createdAt }),
    );
    sessionStorage.setItem(
      `commissioning:creds:${ZONE}`,
      JSON.stringify({ [device.bmcIp]: creds, [other.bmcIp]: creds }),
    );
    const api = fakeCommissioningApi({
      managementSubnets: async () => ({ subnets: [] }),
      progress: async () => ({ success: true, data: [] }),
      commission: () => new Promise(() => undefined),
    });

    renderPage(api);
    fireEvent.click(await screen.findByRole('button', { name: 'Commission 10.99.1.40' }));

    await waitFor(() => expect(screen.getByRole('button', { name: 'Commission 10.99.1.40' })).toBeDisabled());
    expect(screen.getByRole('button', { name: 'Commission 10.99.1.41' })).toBeEnabled();
  });

  it('counts the devices the stage filter leaves out of the detected ones', async () => {
    localStorage.setItem(
      `commissioning:scans:${ZONE}`,
      JSON.stringify([device, { ...device, bmcMac: '3C:EC:EF:AA:BB:EE', bmcIp: '10.99.1.41', enriched: false }]),
    );
    const api = fakeCommissioningApi({
      managementSubnets: async () => ({ subnets: [] }),
      progress: async () => ({ success: true, data: [] }),
    });

    renderPage(api, undefined, { stage: 'done' });
    expect(await screen.findByText('0 of 2 devices')).toHaveClass('text-amber-700');
  });

  it('opens the row of a linked attempt once, and closing it clears the link', async () => {
    localStorage.setItem(`commissioning:scans:${ZONE}`, JSON.stringify([{ ...device, enriched: false }]));
    sessionStorage.setItem(`commissioning:attempts:${ZONE}`, JSON.stringify({ [device.bmcIp]: 'job-1' }));
    const api = fakeCommissioningApi({
      managementSubnets: async () => ({ subnets: [] }),
      progress: async () => ({ success: true, data: [] }),
    });
    const setSearch = vi.fn();

    renderPage(api, setSearch, { attempt: 'job-1' });
    const open = await screen.findByRole('button', { name: 'Hide details for 10.99.1.40' });
    expect(open).toHaveAttribute('aria-expanded', 'true');
    expect(setSearch).not.toHaveBeenCalled();
    fireEvent.click(open);

    expect(setSearch).toHaveBeenCalledWith({ attempt: undefined });
    expect(screen.getByRole('button', { name: 'Show details for 10.99.1.40' })).toHaveAttribute('aria-expanded', 'false');
  });

  it('leaves the row closed when an enrichment starts', async () => {
    localStorage.setItem(`commissioning:scans:${ZONE}`, JSON.stringify([{ ...device, enriched: false }]));
    const api = fakeCommissioningApi({
      managementSubnets: async () => ({ subnets: [] }),
      progress: async () => ({ success: true, data: [] }),
      enrich: async () => ({ success: true, planId: 'job-1' }),
    });
    const setSearch = vi.fn();

    renderPage(api, setSearch);
    fireEvent.click(await screen.findByRole('button', { name: 'Paste Spreadsheet' }));
    fireEvent.change(screen.getByLabelText('Spreadsheet rows'), {
      target: { value: 'BMC IP\tUsername\tPassword\n10.99.1.40\troot\tpw' },
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Fill 1 server' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Enrich 10.99.1.40' }));

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/^Enrichment started/), expect.anything()),
    );
    expect(setSearch).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Show details for 10.99.1.40' })).toHaveAttribute('aria-expanded', 'false');
  });
});
