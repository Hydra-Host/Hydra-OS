import type { DcimDeviceTestRunWithDevice } from '@repo/api-client';
import {
  DEVICE_TEST_RUN_FILTER_FIELDS,
  DeviceTestRunPanel,
  deviceTestRunColumns,
} from '@repo/domain-ui/components/device-test-runs';
import { ServerDataTable } from '@repo/domain-ui/components/server-data-table';
import { isForbiddenError } from '@repo/domain-ui/hooks/api-errors';
import { useServerTable } from '@repo/domain-ui/hooks/use-server-table';
import { Alert, AlertDescription, AlertTitle } from '@repo/ui/components/alert';
import { keepPreviousData } from '@tanstack/react-query';
import { SummaryChip } from '~/components/summary-chips';
import { tsr } from '~/lib/api';

type TestRun = DcimDeviceTestRunWithDevice;

const renderDevice = (run: TestRun) => <SummaryChip kind="server" summary={run.device ?? null} />;

const runColumns = deviceTestRunColumns<TestRun>();
const allColumns = deviceTestRunColumns<TestRun>(renderDevice);

interface DeviceTestRunsTableProps {
  /** Scopes the list to one device and hides the device column. */
  deviceId?: string;
  tableName: string;
}

export function DeviceTestRunsTable({ deviceId, tableName }: DeviceTestRunsTableProps) {
  const table = useServerTable<TestRun>({
    name: tableName,
    columns: deviceId ? runColumns : allColumns,
    filterFields: DEVICE_TEST_RUN_FILTER_FIELDS,
  });

  const query = { ...table.query, deviceId };
  const testRunsQuery = tsr.getServerTestRuns.useQuery({
    queryKey: ['device-test-runs', query],
    queryData: { query },
    placeholderData: keepPreviousData,
  });

  const rows = testRunsQuery.data?.status === 200 ? testRunsQuery.data.body.data : [];
  const meta = testRunsQuery.data?.status === 200 ? testRunsQuery.data.body.meta : undefined;
  const selectedRun = rows.find((row) => row.id === table.panelId);

  const forbidden = isForbiddenError(testRunsQuery.error);

  return (
    <>
      {forbidden && (
        <Alert variant="destructive" className="mb-4">
          <AlertTitle>No access to test runs</AlertTitle>
          <AlertDescription>Your role does not include the device read permission.</AlertDescription>
        </Alert>
      )}
      {testRunsQuery.isError && !forbidden && (
        <Alert variant="destructive" className="mb-4">
          <AlertTitle>Failed to load test runs</AlertTitle>
          <AlertDescription>Test runs could not be loaded right now.</AlertDescription>
        </Alert>
      )}
      <ServerDataTable
        table={table}
        data={rows}
        meta={meta}
        isPending={testRunsQuery.isPending}
        isFetching={testRunsQuery.isFetching && !testRunsQuery.isPending}
        searchPlaceholder="Search by device name or ID..."
        searchLabel="Search test runs"
        searchableFields={['Device name', 'Device ID']}
        emptyMessage={forbidden ? 'You do not have access to test runs' : 'No test runs found'}
        onRowClick={(row) => table.openPanel(row.id)}
      />
      <DeviceTestRunPanel
        run={selectedRun}
        onClose={table.closePanel}
        onStep={(delta) => table.stepPanel(rows, delta)}
        device={!deviceId && selectedRun && renderDevice(selectedRun)}
      />
    </>
  );
}
