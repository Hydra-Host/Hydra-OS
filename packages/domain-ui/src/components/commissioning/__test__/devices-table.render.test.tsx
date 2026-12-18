import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CommissioningProgressItem, ScannedDevice, ZoneLiveOs } from '@repo/api-client';

const { useZoneLiveOsQuery } = vi.hoisted(() => ({
  useZoneLiveOsQuery: vi.fn((): { data?: ZoneLiveOs } => ({ data: undefined })),
}));

vi.mock('@tanstack/react-query', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-query')>()),
  useQuery: useZoneLiveOsQuery,
}));

import { cellClass, colClass, DevicesTable } from '../devices-table';
import { COMMISSION_COLUMNS, EMPTY_CREDS, type DeviceCredentials } from '../model';
import type { UnifiedRow } from '../row-state';
import { withCommissioningApi } from './fake-commissioning-api';

const noop = () => undefined;

function scannedRow(): UnifiedRow {
  const device: ScannedDevice = {
    id: null,
    bmcMac: '3C:EC:EF:AA:BB:CC',
    bmcIp: '10.99.1.22',
    nicMac: '',
    nicIp: '',
    hasIpmi: true,
    hasRedfish: true,
    serial: '',
    boardSerial: '',
    chassisSerial: '',
    manufacturer: '',
    enriched: false,
    enrichmentRead: 'ok',
    commissioningStatus: 'Detected',
  };
  return {
    kind: 'scanned',
    key: device.bmcMac,
    device,
    state: { kind: 'detected', scannedAt: '2026-09-22T14:00:00.000Z' },
    attemptId: null,
  };
}

function progressRow(): UnifiedRow {
  const item: CommissioningProgressItem = {
    deviceId: 'dev-1',
    bmcMac: '52:54:00:AA:BB:CC',
    bmcIp: '10.99.1.31',
    nicMac: null,
    nicIp: null,
    serial: null,
    deviceStatus: 'PLANNED',
    zoneId: 'zone-1',
    zoneOnline: true,
    lifecycleFailed: false,
    lifecycleQualified: false,
    sagaSteps: [],
    cancelledAttempts: 0,
    createdAt: '2026-09-22T13:00:00.000Z',
    updatedAt: '2026-09-22T13:00:00.000Z',
  };
  return {
    kind: 'progress',
    key: item.deviceId,
    item,
    status: 'InProgress',
    state: {
      kind: 'commissioning',
      phase: 'Boot',
      operation: null,
      deadlineAtMs: null,
      budgetMs: null,
      doneSteps: 0,
      totalSteps: 4,
    },
  };
}

function renderTable(
  over: {
    rows?: UnifiedRow[];
    totalRows?: number;
    scanEmptyLines?: string[];
    expanded?: boolean;
    onToggleExpand?: (row: UnifiedRow) => void;
    setCred?: (key: string, patch: Partial<DeviceCredentials>) => void;
    getCreds?: (key: string) => DeviceCredentials;
  } = {},
) {
  const rows = over.rows ?? [];
  return render(
    <DevicesTable
      zoneId="zone-1"
      rows={rows}
      totalRows={over.totalRows ?? rows.length}
      scanEmptyLines={over.scanEmptyLines ?? []}
      now={Date.parse('2026-09-22T14:10:00.000Z')}
      findings={[]}
      blockingCode={null}
      getCreds={over.getCreds ?? (() => EMPTY_CREDS)}
      setCred={over.setCred ?? noop}
      credsPrompt={null}
      onDismissCredsPrompt={noop}
      validatingKeys={new Set()}
      manufacturerByIdentity={{}}
      isExpanded={() => over.expanded ?? false}
      onToggleExpand={over.onToggleExpand ?? noop}
      scannedActions={{ enrich: noop, cancelEnrich: noop, retryEnrich: noop, validate: noop, commission: noop }}
      progressActions={{ acknowledge: noop, cancel: noop, retry: noop, retryStep: noop }}
      committingKeys={new Set()}
    />,
    { wrapper: withCommissioningApi() },
  );
}

describe('DevicesTable empty state', () => {
  it('renders the failed subnets instead of claiming nothing was discovered', () => {
    renderTable({ scanEmptyLines: ['Scan of 192.168.105.0/24 failed: Host discovery timed out'] });

    expect(screen.getByText('Scan of 192.168.105.0/24 failed: Host discovery timed out')).toBeInTheDocument();
    expect(screen.queryByText('No devices discovered.')).not.toBeInTheDocument();
  });

  it('explains an empty table per subnet of the last scan', () => {
    const lines = [
      'No BMC answered on 10.9.0.0/24.',
      '6 hosts answered on 192.168.105.0/24 and all 6 are already registered.',
      'Scan of 10.10.0.0/24 failed: Host discovery timed out for 10.10.0.0/24',
    ];
    renderTable({ scanEmptyLines: lines });

    for (const line of lines) expect(screen.getByText(line)).toBeInTheDocument();
    expect(screen.queryByText('No devices discovered.')).not.toBeInTheDocument();
  });

  it('reads no devices discovered after a scan that covered every subnet', () => {
    renderTable();

    expect(screen.getByText('No devices discovered.')).toBeInTheDocument();
  });

  it('blames the filters when the scan found devices they hide', () => {
    renderTable({ totalRows: 2, scanEmptyLines: ['Scan of 192.168.105.0/24 failed: Host discovery timed out'] });

    expect(screen.getByText('No devices match the active filters.')).toBeInTheDocument();
    expect(screen.queryByText(/Scan of/)).not.toBeInTheDocument();
  });
});

describe('DevicesTable live OS', () => {
  it('offers the zone default beside the os ip override in the expanded row', () => {
    renderTable({ rows: [scannedRow()], expanded: true });

    expect(screen.getByLabelText('Live OS')).toHaveTextContent('Zone default');
    expect(screen.getByText('Light for a simulated machine, full for real hardware')).toBeInTheDocument();
  });

  it('offers the prefix target and a serial console switch that saves on the row', () => {
    const setCred = vi.fn();
    const row = scannedRow();
    renderTable({ rows: [row], expanded: true, setCred });

    expect(screen.getByLabelText('iPXE boot target')).toHaveTextContent('Inherit from prefix');
    expect(screen.getByLabelText('Boot device')).toHaveTextContent('Network (PXE)');
    fireEvent.click(screen.getByRole('switch', { name: 'Serial console option in kernel' }));

    expect(setCred).toHaveBeenCalledWith(row.key, { purgeTtys: true });
  });

  it('shows the serial console off for a saved purge and turning it back on clears the purge', () => {
    const setCred = vi.fn();
    const row = scannedRow();
    renderTable({ rows: [row], expanded: true, setCred, getCreds: () => ({ ...EMPTY_CREDS, purgeTtys: true }) });

    const toggle = screen.getByRole('switch', { name: 'Serial console option in kernel' });
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);

    expect(setCred).toHaveBeenCalledWith(row.key, { purgeTtys: false });
  });

  it('names the zone default from the zone live os query the zone card shares', () => {
    useZoneLiveOsQuery.mockReturnValueOnce({
      data: {
        liveOs: 'brokkr-live-light',
        platformDefault: 'brokkr-live',
        options: [
          { slug: 'brokkr-live', name: 'Brokkr Live OS Bundle' },
          { slug: 'brokkr-live-light', name: 'Brokkr Live OS Bundle (Light)' },
        ],
      },
    });

    renderTable({ rows: [scannedRow()], expanded: true });

    expect(screen.getByLabelText('Live OS')).toHaveTextContent('Zone default (Brokkr Live OS Bundle (Light))');
    expect(screen.getByLabelText('Live OS')).toHaveAttribute('title', 'Zone default (Brokkr Live OS Bundle (Light))');
    expect(screen.getByLabelText('Live OS').querySelector(':scope > span')).toHaveTextContent(
      'Zone default (Brokkr Live OS Bundle (Light))',
    );
    expect(useZoneLiveOsQuery).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: ['zone', 'zone-1', 'live-os'] }),
    );
  });
});

describe('DevicesTable column tiers', () => {
  it('hides the serial column until the table is 96rem wide and always shows bmc ip', () => {
    renderTable({ rows: [scannedRow()] });

    const serial = screen.getByRole('button', { name: 'Sort by Serial' }).closest('th');
    expect(serial).toHaveClass('hidden', '@min-[96rem]:table-cell');
    expect(screen.getByRole('button', { name: 'Sort by BMC IP' }).closest('th')).not.toHaveClass('hidden');
  });

  it('lets the status cell wrap', () => {
    renderTable({ rows: [scannedRow()] });

    expect(screen.getByText('Detected').closest('td')).toHaveClass('whitespace-normal');
  });

  it('shows the facts a narrow table hides in the open row', () => {
    const row = scannedRow();
    if (row.kind === 'scanned') {
      row.device.nicMac = '3C:EC:EF:11:22:33';
      row.device.serial = 'SN-42';
      row.device.manufacturer = 'Supermicro';
    }
    renderTable({ rows: [row], expanded: true });

    expect(screen.getByText('NIC MAC', { selector: 'dt' })).toBeInTheDocument();
    expect(screen.getByText('3C:EC:EF:11:22:33', { selector: 'dd' })).toBeInTheDocument();
    expect(screen.getByText('SN-42', { selector: 'dd' })).toBeInTheDocument();
    expect(screen.getByText('Supermicro', { selector: 'dd' })).toBeInTheDocument();
    expect(screen.getByText('Capabilities', { selector: 'dt' })).toBeInTheDocument();
  });
});

describe('DevicesTable row expander', () => {
  it('renders a closed chevron that names its row and controls nothing yet', () => {
    renderTable({ rows: [scannedRow()] });

    const chevron = screen.getByRole('button', { name: 'Show details for 10.99.1.22' });
    expect(chevron).toHaveAttribute('aria-expanded', 'false');
    expect(chevron).not.toHaveAttribute('aria-controls');
    expect(chevron.closest('tr')).toHaveAttribute('data-state', 'closed');
  });

  it('toggles the row from the chevron', () => {
    const onToggleExpand = vi.fn();
    const row = scannedRow();
    renderTable({ rows: [row], onToggleExpand });

    fireEvent.click(screen.getByRole('button', { name: 'Show details for 10.99.1.22' }));

    expect(onToggleExpand).toHaveBeenCalledTimes(1);
    expect(onToggleExpand).toHaveBeenCalledWith(row);
  });

  it('toggles the row from a click on its text', () => {
    const onToggleExpand = vi.fn();
    renderTable({ rows: [scannedRow()], onToggleExpand });

    fireEvent.click(screen.getByText('3C:EC:EF:AA:BB:CC'));

    expect(onToggleExpand).toHaveBeenCalledTimes(1);
  });

  it('leaves the row alone when an action or the credentials control is clicked', () => {
    const onToggleExpand = vi.fn();
    renderTable({ rows: [scannedRow()], onToggleExpand });

    fireEvent.click(screen.getByRole('button', { name: 'Enrich 10.99.1.22' }));
    fireEvent.click(screen.getByRole('button', { name: 'Enter BMC credentials for 10.99.1.22' }));
    fireEvent.click(screen.getByRole('link', { name: '10.99.1.22' }));

    expect(onToggleExpand).not.toHaveBeenCalled();
  });

  it('opens the BMC in a new tab from its IP', () => {
    renderTable({ rows: [scannedRow()] });

    const link = screen.getByRole('link', { name: '10.99.1.22' });
    expect(link).toHaveAttribute('href', 'https://10.99.1.22');
    expect(link).toHaveAttribute('target', '_blank');
  });

  it('marks the open row and points its chevron at the detail row', () => {
    renderTable({ rows: [scannedRow()], expanded: true });

    const chevron = screen.getByRole('button', { name: 'Hide details for 10.99.1.22' });
    expect(chevron).toHaveAttribute('aria-expanded', 'true');
    expect(chevron.closest('tr')).toHaveAttribute('data-state', 'open');
    const detailId = chevron.getAttribute('aria-controls');
    const detail = detailId === null ? null : document.getElementById(detailId);
    expect(detail).not.toBeNull();
    expect(detail).toContainElement(screen.getByLabelText('Live OS'));
  });

  it('renders the status as text rather than a button', () => {
    renderTable({ rows: [scannedRow()] });

    expect(screen.getByText('Detected')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Detected/ })).not.toBeInTheDocument();
  });

  it('opens the step dialog of a progress row from its expander button', () => {
    renderTable({ rows: [progressRow()] });

    const opener = screen.getByRole('button', { name: 'Show commissioning step detail for 10.99.1.31' });
    expect(opener).toHaveAttribute('aria-haspopup', 'dialog');
    fireEvent.click(opener);

    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(opener.closest('tr')).toHaveAttribute('data-state', 'open');
  });

  it('bounds the step dialog to the viewport and scrolls the phases inside it', () => {
    renderTable({ rows: [progressRow()] });

    fireEvent.click(screen.getByRole('button', { name: 'Show commissioning step detail for 10.99.1.31' }));

    const dialog = within(screen.getByRole('dialog'));
    expect(screen.getByRole('dialog')).toHaveClass('flex', 'max-h-[85vh]', 'flex-col');
    const phases = dialog.getByRole('heading', { name: 'Server Prep' }).closest('.overflow-y-auto');
    expect(phases).toHaveClass('min-h-0', 'flex-1');
    expect(phases).not.toContainElement(dialog.getByRole('heading', { name: '52:54:00:AA:BB:CC' }));
    expect(phases).not.toContainElement(dialog.getByRole('button', { name: 'Close' }));
  });
});

describe('DevicesTable column order', () => {
  it.each([
    ['scanned', scannedRow],
    ['progress', progressRow],
  ])('lays out a %s row in the column catalog order behind the expander', (_kind, makeRow) => {
    renderTable({ rows: [makeRow()] });

    const body = screen.getAllByRole('row').find((row) => row.querySelector('td') !== null);
    const cells = Array.from(body?.querySelectorAll('td') ?? []).slice(1);

    expect(cells).toHaveLength(COMMISSION_COLUMNS.length);
    COMMISSION_COLUMNS.forEach((column, index) => {
      expect(cells[index]).toHaveClass(...cellClass(column.id).split(' '));
    });
  });

  it('declares one col per catalog column behind the expander col', () => {
    renderTable({ rows: [scannedRow()] });

    const cols = Array.from(document.querySelectorAll('colgroup col')).slice(1);

    expect(cols).toHaveLength(COMMISSION_COLUMNS.length);
    COMMISSION_COLUMNS.forEach((column, index) => {
      const width = colClass(column.id);
      if (width !== '') expect(cols[index]).toHaveClass(...width.split(' '));
    });
  });
});

describe('DevicesTable full-width cells', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.documentElement.style.fontSize = '';
  });

  it('spans the detail row over only the columns the container width shows', () => {
    const resize: { notify?: (width: number) => void } = {};
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: (entries: Array<{ contentRect: { width: number } }>) => void) {
          resize.notify = (width) => callback([{ contentRect: { width } }]);
        }
        observe() {}
        disconnect() {}
      },
    );
    document.documentElement.style.fontSize = '16px';
    const row = scannedRow();
    const { container } = renderTable({ rows: [row], expanded: true });

    act(() => resize.notify?.(80 * 16));

    const shown = COMMISSION_COLUMNS.filter((col) => col.minWidth <= 80).length;
    expect(shown).toBeLessThan(COMMISSION_COLUMNS.length);
    expect(container.querySelector(`[id="detail-${row.key}"] td`)).toHaveAttribute('colspan', String(shown + 1));
  });
});
