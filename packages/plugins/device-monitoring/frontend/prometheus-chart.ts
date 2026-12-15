import { isRecord } from '@repo/utils';
import { z } from 'zod';

const PrometheusSampleSchema = z.tuple([z.number(), z.string()]);

const PrometheusSeriesSchema = z.object({
  metric: z.record(z.string(), z.string()),
  values: z.array(PrometheusSampleSchema).optional(),
});

const PrometheusMatrixDataSchema = z.object({
  result: z.array(PrometheusSeriesSchema).optional(),
});

type PrometheusSeries = z.infer<typeof PrometheusSeriesSchema>;
type SeriesLabels = Record<string, string>;

export type ChartPoint = Record<string, number>;

export interface DashboardPanel {
  key: string;
  title: string;
  unit: string;
  metrics: readonly string[];
  seriesName: (labels: SeriesLabels) => string;
  includes?: (labels: SeriesLabels) => boolean;
  combine: 'max' | 'sum';
}

export interface PanelData {
  points: ChartPoint[];
  seriesNames: string[];
}

const byGpu = (labels: SeriesLabels) => (labels.gpu === undefined ? 'GPU' : `GPU ${labels.gpu}`);

export const DASHBOARD_PANELS: readonly DashboardPanel[] = [
  {
    key: 'gpu-temperature',
    title: 'GPU Temperature',
    unit: '°C',
    metrics: ['gpu_temperature_celsius'],
    seriesName: byGpu,
    combine: 'max',
  },
  {
    key: 'gpu-utilization',
    title: 'GPU Utilization',
    unit: '%',
    metrics: ['gpu_graphics_engine_activity_percent'],
    seriesName: byGpu,
    combine: 'max',
  },
  {
    key: 'nvlink-bandwidth',
    title: 'NVLink Bandwidth (all GPUs)',
    unit: 'Gbps',
    metrics: ['gpu_nvlink_rx_bandwidth_gbps', 'gpu_nvlink_tx_bandwidth_gbps'],
    seriesName: (labels) => (labels.__name__ === 'gpu_nvlink_rx_bandwidth_gbps' ? 'RX' : 'TX'),
    combine: 'sum',
  },
  {
    key: 'psu-power',
    title: 'PSU Power Consumption',
    unit: 'W',
    metrics: ['psu_total_power_consumed_watts'],
    seriesName: () => 'Total',
    combine: 'max',
  },
  {
    key: 'system-temperature',
    title: 'System Temperature',
    unit: '°C',
    metrics: ['bmc_system_temperature_celsius'],
    seriesName: (labels) => labels.sensor ?? 'System',
    combine: 'max',
  },
  {
    key: 'cpu-utilization',
    title: 'CPU Utilization',
    unit: '%',
    metrics: ['bmc_utilization_percent'],
    includes: (labels) => /cpu/i.test(labels.sensor ?? ''),
    seriesName: () => 'CPU',
    combine: 'max',
  },
  {
    key: 'cpu-temperature',
    title: 'CPU Temperature',
    unit: '°C',
    metrics: ['cpu_temperature_celsius'],
    seriesName: (labels) => (labels.cpu === undefined ? 'CPU' : `CPU ${labels.cpu}`),
    combine: 'max',
  },
];

export const DASHBOARD_METRIC_NAMES: readonly string[] = [
  ...new Set(DASHBOARD_PANELS.flatMap((panel) => panel.metrics)),
];

export function parsePrometheusMatrix(data: unknown): PrometheusSeries[] {
  if (!isRecord(data)) return [];
  const parsed = PrometheusMatrixDataSchema.safeParse(data);
  return parsed.success ? (parsed.data.result ?? []) : [];
}

export function buildPanelData(data: unknown, panel: DashboardPanel): PanelData {
  const timeMap = new Map<number, ChartPoint>();
  const seriesNames = new Set<string>();

  for (const series of parsePrometheusMatrix(data)) {
    const name = series.metric.__name__;
    if (name === undefined || !panel.metrics.includes(name)) continue;
    if (panel.includes && !panel.includes(series.metric)) continue;

    const seriesName = panel.seriesName(series.metric);
    for (const [timestamp, raw] of series.values ?? []) {
      const value = Number.parseFloat(raw);
      if (!Number.isFinite(value)) continue;
      const point = timeMap.get(timestamp) ?? { timestamp };
      const previous = point[seriesName];
      point[seriesName] =
        previous === undefined ? value : panel.combine === 'sum' ? previous + value : Math.max(previous, value);
      timeMap.set(timestamp, point);
      seriesNames.add(seriesName);
    }
  }

  return {
    points: Array.from(timeMap.values()).sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0)),
    seriesNames: [...seriesNames].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
  };
}
