import { envDefault, secretSetting } from '@hydrahost/plugin-sdk';
import { createPaginatedResponseSchema, PaginationQuerySchema } from '@repo/api-client';
import { z } from 'zod';

export const DeviceMonitoringConfigSchema = z.object({
  thanosBaseUrl: z
    .string()
    .default(envDefault('AIVEN_THANOS_BASE_URL'))
    .describe(
      'Thanos/Prometheus query HTTP base URL (AIVEN_THANOS_BASE_URL). Empty disables the proxy with HTTP 503; the hub still boots.',
    ),
  thanosUsername: z
    .string()
    .default(envDefault('AIVEN_THANOS_USERNAME'))
    .describe('Basic-auth username for the query endpoint (AIVEN_THANOS_USERNAME).'),
  thanosPassword: secretSetting(z.string())
    .default(envDefault('AIVEN_THANOS_PASSWORD'))
    .describe('Basic-auth password for the query endpoint (AIVEN_THANOS_PASSWORD).'),
});
export type DeviceMonitoringConfig = z.infer<typeof DeviceMonitoringConfigSchema>;

export const DeviceMonitoringDeviceIdParamSchema = z.object({
  deviceId: z
    .string()
    .min(1)
    .max(128)
    .describe(
      'Device whose metrics are queried: its UUID, internal name, an alias that an installed device-alias provider resolves, or the name or hostname of one of the caller active deployments. Returned series carry this value as their hostname label.',
    ),
});

export const DeviceMonitoringDeploymentIdParamSchema = z.object({
  id: z.string().uuid().describe('UUID of one of the caller active deployments whose device metrics are queried.'),
});

export const MetricNamesQuerySchema = PaginationQuerySchema;
export const MetricNamesPageSchema = createPaginatedResponseSchema(
  z.string().describe('Prometheus metric name recorded for the device.'),
);
export type MetricNamesPage = z.infer<typeof MetricNamesPageSchema>;

export const DeviceMetricsQuerySchema = z.object({
  metricNames: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .describe('Metric name(s) to query; a single string or an array of names.'),
  startTime: z.string().optional().describe('Start of the time range as ISO 8601 or a Unix timestamp.'),
  endTime: z.string().optional().describe('End of the time range as ISO 8601 or a Unix timestamp.'),
  step: z.string().optional().describe('Query resolution step width (e.g. "15s", "1m", "5m").'),
});
export type DeviceMetricsQuery = z.infer<typeof DeviceMetricsQuerySchema>;

export const PrometheusResponseSchema = z.object({
  status: z.string().describe('Prometheus query result status (e.g. "success" or "error").'),
  data: z.unknown().optional().describe('Prometheus query result payload (vector, matrix, or label values).'),
  error: z.string().optional().describe('Error message when the query failed.'),
  errorType: z.string().optional().describe('Classification of the error (e.g. "bad_data", "timeout").'),
});
export type PrometheusResponse = z.infer<typeof PrometheusResponseSchema>;

export const DeviceMonitoringErrorSchema = z.object({
  message: z.string().describe('Why the monitoring request was rejected.'),
});

export const MonitorableDeviceSchema = z.object({
  id: z.string().uuid().describe('Device UUID used as the Prometheus hostname label.'),
  name: z.string().describe('Canonical device name.'),
  nickname: z.string().nullable().describe('Operator-assigned nickname, or null when none is set.'),
});
export type MonitorableDevice = z.infer<typeof MonitorableDeviceSchema>;

export const MonitorableDevicesResponseSchema = z.object({
  data: z.array(MonitorableDeviceSchema).describe('Devices the caller can query metrics for.'),
});
export type MonitorableDevicesResponse = z.infer<typeof MonitorableDevicesResponseSchema>;

export const MonitorableDevicesQuerySchema = PaginationQuerySchema;
export const MonitorableDevicesPageSchema = createPaginatedResponseSchema(MonitorableDeviceSchema);
export type MonitorableDevicesPage = z.infer<typeof MonitorableDevicesPageSchema>;

export const AvailableMetricsResponseSchema = z.object({
  data: z.array(z.string()).describe('Prometheus metric names available for the device.'),
});
export type AvailableMetricsResponse = z.infer<typeof AvailableMetricsResponseSchema>;
