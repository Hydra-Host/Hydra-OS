import type { PrometheusResponse } from '../../schemas';

export interface PrometheusQueryParams {
  query?: string;
  start?: string;
  end?: string;
  step?: string;
  'match[]'?: string | string[];
  [key: string]: string | string[] | undefined;
}

export interface DeviceMonitoringAdapter {
  isConfigured(): boolean;
  proxyPrometheusQuery(prometheusPath: string, queryParams: PrometheusQueryParams): Promise<PrometheusResponse>;
  getAvailableMetricsForDevice(hostnames: readonly string[]): Promise<string[]>;
}
