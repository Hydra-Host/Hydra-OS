import { describe, expect, it } from 'vitest';

import { buildPanelData, DASHBOARD_METRIC_NAMES, DASHBOARD_PANELS, type DashboardPanel } from '../prometheus-chart';

function panel(key: string): DashboardPanel {
  const found = DASHBOARD_PANELS.find((candidate) => candidate.key === key);
  if (!found) throw new Error(`no panel ${key}`);
  return found;
}

describe('DASHBOARD_METRIC_NAMES', () => {
  it('queries the Support Detail metrics once each', () => {
    expect(DASHBOARD_METRIC_NAMES).toEqual([
      'gpu_temperature_celsius',
      'gpu_graphics_engine_activity_percent',
      'gpu_nvlink_rx_bandwidth_gbps',
      'gpu_nvlink_tx_bandwidth_gbps',
      'psu_total_power_consumed_watts',
      'bmc_system_temperature_celsius',
      'bmc_utilization_percent',
      'cpu_temperature_celsius',
    ]);
  });
});

describe('buildPanelData', () => {
  it('returns no points for non-matrix payloads', () => {
    expect(buildPanelData(undefined, panel('gpu-temperature'))).toEqual({ points: [], seriesNames: [] });
    expect(buildPanelData({ resultType: 'vector' }, panel('gpu-temperature'))).toEqual({
      points: [],
      seriesNames: [],
    });
  });

  it('draws one line per GPU and ignores the metrics of other panels', () => {
    const data = {
      result: [
        { metric: { __name__: 'gpu_temperature_celsius', gpu: '10' }, values: [[100, '50']] },
        {
          metric: { __name__: 'gpu_temperature_celsius', gpu: '2' },
          values: [
            [100, '41.5'],
            [200, '42'],
          ],
        },
        { metric: { __name__: 'cpu_temperature_celsius', cpu: '1' }, values: [[100, '60']] },
      ],
    };

    expect(buildPanelData(data, panel('gpu-temperature'))).toEqual({
      points: [
        { timestamp: 100, 'GPU 10': 50, 'GPU 2': 41.5 },
        { timestamp: 200, 'GPU 2': 42 },
      ],
      seriesNames: ['GPU 2', 'GPU 10'],
    });
  });

  it('sums NVLink bandwidth of all GPUs per direction', () => {
    const data = {
      result: [
        { metric: { __name__: 'gpu_nvlink_rx_bandwidth_gbps', gpu: '0' }, values: [[100, '1.5']] },
        { metric: { __name__: 'gpu_nvlink_rx_bandwidth_gbps', gpu: '1' }, values: [[100, '2']] },
        { metric: { __name__: 'gpu_nvlink_tx_bandwidth_gbps', gpu: '0' }, values: [[100, '3']] },
      ],
    };

    expect(buildPanelData(data, panel('nvlink-bandwidth'))).toEqual({
      points: [{ timestamp: 100, RX: 3.5, TX: 3 }],
      seriesNames: ['RX', 'TX'],
    });
  });

  it('keeps only the CPU sensors of bmc_utilization_percent', () => {
    const data = {
      result: [
        { metric: { __name__: 'bmc_utilization_percent', sensor: 'System Board CPU Usage' }, values: [[100, '12']] },
        { metric: { __name__: 'bmc_utilization_percent', sensor: '%F_60_FAN_1_2' }, values: [[100, '81']] },
      ],
    };

    expect(buildPanelData(data, panel('cpu-utilization'))).toEqual({
      points: [{ timestamp: 100, CPU: 12 }],
      seriesNames: ['CPU'],
    });
  });

  it('drops samples that are not numbers', () => {
    const data = {
      result: [
        {
          metric: { __name__: 'psu_total_power_consumed_watts' },
          values: [
            [100, 'NaN'],
            [200, '5197'],
          ],
        },
      ],
    };

    expect(buildPanelData(data, panel('psu-power'))).toEqual({
      points: [{ timestamp: 200, Total: 5197 }],
      seriesNames: ['Total'],
    });
  });
});
