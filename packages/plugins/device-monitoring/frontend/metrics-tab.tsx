import { ServerDataTable } from '@repo/domain-ui/components/server-data-table';
import { useServerTable, type ServerColumnDef } from '@repo/domain-ui/hooks/use-server-table';
import { Button } from '@repo/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@repo/ui/components/card';
import {
  ChartContainer,
  ChartLegend,
  ChartLegendContent,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from '@repo/ui/components/chart';
import { isRecord, unwrapErrorMessage } from '@repo/utils';
import { Activity, Loader2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { CartesianGrid, Line, LineChart, XAxis, YAxis } from 'recharts';

import type { MonitorableDevice } from '../schemas';

import { tsr } from './client';
import { devicesEmptyMessage } from './devices-empty-message';
import { buildPanelData, DASHBOARD_METRIC_NAMES, DASHBOARD_PANELS, type DashboardPanel } from './prometheus-chart';

const TIME_RANGES = [
  { label: '1h', seconds: 3600, step: '60' },
  { label: '6h', seconds: 21600, step: '300' },
  { label: '12h', seconds: 43200, step: '600' },
  { label: '24h', seconds: 86400, step: '1200' },
  { label: '36h', seconds: 129600, step: '1800' },
] as const;

const CHART_COLORS = Array.from({ length: 10 }, (_, index) => `var(--color-chart-${index + 1})`);

const EMPTY_DEVICES: MonitorableDevice[] = [];

const DEVICE_COLUMNS: ServerColumnDef<MonitorableDevice>[] = [
  {
    id: 'nickname',
    header: 'Device',
    sortField: 'nickname',
    cell: ({ row }) => row.original.nickname ?? row.original.name,
  },
  {
    accessorKey: 'name',
    header: 'Hostname',
    sortField: 'name',
    cell: ({ row }) => row.original.name,
    breakpoint: 'tablet',
  },
];

function deviceLabel(device: MonitorableDevice): string {
  return device.nickname ?? device.name;
}

export function MetricsTab({ enabled }: { enabled: boolean }) {
  const table = useServerTable<MonitorableDevice>({
    name: 'device-monitoring-devices',
    columns: DEVICE_COLUMNS,
    defaultPageSize: 10,
  });
  const [selectedDevice, setSelectedDevice] = useState<MonitorableDevice | null>(null);

  const devicesQuery = tsr.listMonitorableDevicesPage.useQuery({
    queryKey: ['device-monitoring-devices-page', table.query],
    queryData: { query: table.query },
    enabled,
  });

  const page = devicesQuery.data?.status === 200 ? devicesQuery.data.body : null;
  const devices = page?.data ?? EMPTY_DEVICES;
  const selectedDeviceId = table.panelId ?? '';
  const knownDevice =
    selectedDevice?.id === selectedDeviceId ? selectedDevice : devices.find((device) => device.id === selectedDeviceId);
  const selectedName = knownDevice ? deviceLabel(knownDevice) : selectedDeviceId;

  const selectDevice = (device: MonitorableDevice) => {
    setSelectedDevice(device);
    table.openPanel(device.id);
  };

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>Devices</CardTitle>
          <CardDescription>Select a device to view its hardware metrics.</CardDescription>
        </CardHeader>
        <CardContent>
          <ServerDataTable
            table={table}
            data={devices}
            meta={page?.meta}
            isPending={devicesQuery.isPending}
            isFetching={devicesQuery.isFetching && !devicesQuery.isPending}
            searchPlaceholder="Search devices..."
            searchLabel="Search devices"
            searchableFields={['Device', 'Hostname']}
            emptyMessage={devicesEmptyMessage(devicesQuery.error)}
            onRowClick={selectDevice}
          />
        </CardContent>
      </Card>

      {selectedDeviceId !== '' && (
        <DeviceMetrics key={selectedDeviceId} enabled={enabled} deviceId={selectedDeviceId} label={selectedName} />
      )}
    </div>
  );
}

function DeviceMetrics({ enabled, deviceId, label }: { enabled: boolean; deviceId: string; label: string }) {
  const [timeRangeIndex, setTimeRangeIndex] = useState(0);
  const timeRange = TIME_RANGES[timeRangeIndex] ?? TIME_RANGES[0];

  const { startTime, endTime } = useMemo(() => {
    const end = Date.now();
    return {
      startTime: new Date(end - timeRange.seconds * 1000).toISOString(),
      endTime: new Date(end).toISOString(),
    };
  }, [timeRange]);

  const metricsQuery = tsr.getDeviceMetrics.useQuery({
    queryKey: ['device-monitoring-dashboard', deviceId, startTime, endTime, timeRange.step],
    queryData: {
      params: { deviceId },
      query: { metricNames: [...DASHBOARD_METRIC_NAMES], startTime, endTime, step: timeRange.step },
    },
    enabled,
  });

  const response = metricsQuery.data;
  const data = response?.status === 200 ? response.body.data : undefined;
  const error =
    response === undefined || response.status === 200
      ? null
      : unwrapErrorMessage(response, `Request failed (${response.status}).`);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Metrics</CardTitle>
        <CardDescription>
          {label}, last {timeRange.label}
        </CardDescription>
        <div className="flex flex-wrap items-center gap-2 pt-2">
          <span className="text-muted-foreground text-sm">Time range:</span>
          {TIME_RANGES.map((range, index) => (
            <Button
              key={range.label}
              variant={index === timeRangeIndex ? 'default' : 'outline'}
              size="sm"
              onClick={() => setTimeRangeIndex(index)}
            >
              {range.label}
            </Button>
          ))}
        </div>
      </CardHeader>
      <CardContent>
        {metricsQuery.isPending ? (
          <div className="flex h-64 items-center justify-center">
            <Loader2 className="text-muted-foreground h-8 w-8 animate-spin" />
          </div>
        ) : error !== null ? (
          <p className="text-destructive text-sm">{error}</p>
        ) : (
          <div className="grid gap-4 lg:grid-cols-2">
            {DASHBOARD_PANELS.map((panel) => (
              <MetricPanel key={panel.key} panel={panel} data={data} />
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function MetricPanel({ panel, data }: { panel: DashboardPanel; data: unknown }) {
  const { points, seriesNames } = useMemo(() => buildPanelData(data, panel), [data, panel]);

  const chartConfig: ChartConfig = useMemo(() => {
    const config: ChartConfig = {};
    for (const [index, name] of seriesNames.entries()) {
      config[name] = { label: name, color: CHART_COLORS[index % CHART_COLORS.length] };
    }
    return config;
  }, [seriesNames]);

  return (
    <div className="rounded-md border p-4">
      <h4 className="mb-2 font-mono text-sm font-medium">
        {panel.title} ({panel.unit})
      </h4>
      {points.length === 0 ? (
        <div className="flex h-[260px] flex-col items-center justify-center">
          <Activity className="text-muted-foreground mb-2 h-8 w-8" />
          <p className="text-muted-foreground text-sm">This device reports no data for this metric.</p>
        </div>
      ) : (
        <ChartContainer config={chartConfig} className="h-[260px] w-full">
          <LineChart data={points}>
            <CartesianGrid strokeDasharray="3 3" />
            <XAxis
              dataKey="timestamp"
              tickFormatter={(ts) =>
                typeof ts === 'number'
                  ? new Date(ts * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
                  : ''
              }
            />
            <YAxis width={48} />
            <ChartTooltip
              content={
                <ChartTooltipContent
                  labelFormatter={(_, payload) => {
                    const first = payload?.[0];
                    if (!first || !isRecord(first.payload)) return '';
                    const timestamp = first.payload.timestamp;
                    if (typeof timestamp !== 'number') return '';
                    return new Date(timestamp * 1000).toLocaleString();
                  }}
                />
              }
            />
            <ChartLegend content={<ChartLegendContent />} />
            {seriesNames.map((name, index) => (
              <Line
                key={name}
                type="monotone"
                dataKey={name}
                stroke={CHART_COLORS[index % CHART_COLORS.length]}
                strokeWidth={2}
                dot={false}
                connectNulls
              />
            ))}
          </LineChart>
        </ChartContainer>
      )}
    </div>
  );
}
