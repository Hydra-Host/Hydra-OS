// @vitest-environment jsdom
// Row clicks open the run panel, arrow keys step it, and a device scope hides the device column and row.
import type { DcimDeviceTestRunWithDevice } from '@repo/api-client';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { getServerTestRuns, openPanel, closePanel, stepPanel, serverTableOptions, panel } = vi.hoisted(() => ({
  getServerTestRuns: vi.fn(),
  openPanel: vi.fn(),
  closePanel: vi.fn(),
  stepPanel: vi.fn(),
  serverTableOptions: vi.fn(),
  panel: { id: undefined as string | undefined },
}));

vi.mock('~/lib/api', () => ({ tsr: { getServerTestRuns: { useQuery: getServerTestRuns } } }));
vi.mock('~/components/summary-chips', () => ({
  SummaryChip: ({ summary }: { summary: { name: string } | null }) => <span>chip {summary?.name}</span>,
}));
vi.mock('@repo/domain-ui/hooks/use-server-table', () => ({
  useServerTable: (options: unknown) => {
    serverTableOptions(options);
    return { query: { page: 1, pageSize: 25 }, openPanel, closePanel, stepPanel, panelId: panel.id };
  },
}));
vi.mock('@repo/domain-ui/components/server-data-table', () => ({
  ServerDataTable: ({
    data,
    emptyMessage,
    onRowClick,
  }: {
    data: DcimDeviceTestRunWithDevice[];
    emptyMessage: string;
    onRowClick: (row: DcimDeviceTestRunWithDevice) => void;
  }) => (
    <ul>
      {data.length === 0 && <li>{emptyMessage}</li>}
      {data.map((row) => (
        <li key={row.id}>
          <button type="button" onClick={() => onRowClick(row)}>
            row {row.id}
          </button>
        </li>
      ))}
    </ul>
  ),
}));

import { DeviceTestRunsTable } from './device-test-runs-table';

const DEVICE_ID = '22222222-2222-4222-8222-222222222222';

function run(id: string): DcimDeviceTestRunWithDevice {
  return {
    id,
    deviceId: DEVICE_ID,
    type: 'GpuBurnIn',
    status: 'Completed',
    startTime: '2026-11-01T10:00:00.000Z',
    endTime: '2026-11-01T10:02:00.000Z',
    durationSeconds: 120,
    testPassed: true,
    data: null,
    createdAt: '2026-11-01T10:00:00.000Z',
    updatedAt: '2026-11-01T10:02:00.000Z',
    device: { id: DEVICE_ID, name: 'gpu-node-01', gpuModel: 'H100' },
  };
}

const rows = [run('run-1'), run('run-2')];

const columnIds = () => serverTableOptions.mock.calls[0][0].columns.map((column: { id: string }) => column.id);

describe('DeviceTestRunsTable', () => {
  beforeEach(() => {
    panel.id = undefined;
    getServerTestRuns.mockReturnValue({
      data: { status: 200, body: { data: rows, meta: { page: 1, pageSize: 25, total: 2, totalPages: 1 } } },
      isPending: false,
      isFetching: false,
      isError: false,
    });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('opens the panel on the clicked run', () => {
    render(<DeviceTestRunsTable tableName="test-runs" />);

    fireEvent.click(screen.getByRole('button', { name: 'row run-2' }));

    expect(openPanel).toHaveBeenCalledWith('run-2');
  });

  it('shows the selected run with its device and steps over the listed rows', () => {
    panel.id = 'run-1';
    render(<DeviceTestRunsTable tableName="test-runs" />);

    expect(columnIds()[0]).toBe('deviceId');
    expect(screen.getByRole('dialog')).toHaveTextContent('GPU Burn-in');
    expect(screen.getByText('Device')).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toHaveTextContent('chip gpu-node-01');

    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'ArrowDown' });

    expect(stepPanel).toHaveBeenCalledWith(rows, 1);
  });

  it('hides the device column and the panel device row on a device tab', () => {
    panel.id = 'run-1';
    render(<DeviceTestRunsTable tableName="device-test-runs" deviceId={DEVICE_ID} />);

    expect(columnIds()).not.toContain('deviceId');
    expect(screen.getByRole('dialog')).toHaveTextContent('GPU Burn-in');
    expect(screen.queryByText('Device')).not.toBeInTheDocument();
    expect(getServerTestRuns.mock.calls[0][0].queryData.query.deviceId).toBe(DEVICE_ID);
  });

  it('shows a permission message when the list is refused', () => {
    getServerTestRuns.mockReturnValue({
      data: undefined,
      error: { status: 403, body: { message: 'You do not have permission to perform this action' } },
      isPending: false,
      isFetching: false,
      isError: true,
    });
    render(<DeviceTestRunsTable tableName="test-runs" />);

    expect(screen.getByText('No access to test runs')).toBeInTheDocument();
    expect(screen.queryByText('Failed to load test runs')).not.toBeInTheDocument();
    expect(screen.getByText('You do not have access to test runs')).toBeInTheDocument();
    expect(screen.queryByText('No test runs found')).not.toBeInTheDocument();
  });
});
