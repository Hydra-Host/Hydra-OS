import { envDefault, secretSetting } from '@hydrahost/plugin-sdk';
import { createPaginatedResponseSchema, PaginationQuerySchema } from '@repo/api-client';
import { z } from 'zod';

// vendor-rated maximum board power (TDP/TGP) per accelerator, keyed by Gpu.model as the GPU inventory reports it
export const RATED_GPU_WATTS: Readonly<Record<string, number>> = {
  'NVIDIA B300 SXM6 AC': 1100,
  'NVIDIA B300 SXM6 PC': 1100,
  'NVIDIA B200': 1000,
  'NVIDIA H200': 700,
  'NVIDIA H100 80GB HBM3': 700,
  'NVIDIA H100 NVL': 400,
  'NVIDIA GH200 480GB': 1000,
  'NVIDIA A100-SXM4-80GB': 400,
  'NVIDIA RTX PRO 6000 Blackwell Server Edition': 600,
  'NVIDIA RTX PRO 6000 Blackwell Workstation Edition': 600,
  'NVIDIA GeForce RTX 5090': 575,
  'NVIDIA GeForce RTX 4090': 450,
  'NVIDIA GeForce RTX 3090': 350,
  'NVIDIA L40S': 350,
  'NVIDIA A10': 150,
  'NVIDIA A100-SXM4-40GB': 400,
  'NVIDIA A100 80GB PCIe': 300,
  'NVIDIA RTX A6000': 300,
  'NVIDIA RTX PRO 5000 Blackwell': 300,
  'NVIDIA RTX PRO 5000 72GB Blackwell': 300,
  'Quadro RTX 8000': 295,
  'NVIDIA T1000 8GB': 50,
  'Intel Gaudi2': 600,
};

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
  liveGpuPowerAlertGpuFactor: z
    .number()
    .positive()
    .max(1)
    .default(0.5)
    .describe(
      "Share of the summed rated power of a device's GPUs that its BMC chassis power must exceed to raise the live GPU power alert.",
    ),
  liveGpuPowerAlertGpuWatts: z
    .record(z.string().min(1), z.number().int().positive())
    .default(RATED_GPU_WATTS)
    .describe(
      'Rated board power in watts per GPU model, keyed by the exact Gpu.model string. Entries are merged over the built-in table, so a key adds a model or replaces its wattage.',
    ),
  liveGpuPowerAlertWattsByModel: z
    .record(z.string().min(1), z.number().int().positive())
    .default({})
    .describe(
      'Live GPU power alert threshold in watts per device model slug. It replaces the threshold computed from the GPUs.',
    ),
  liveGpuPowerAlertMinutes: z
    .number()
    .int()
    .min(1)
    .max(60)
    .default(10)
    .describe('Minutes every BMC power sample must stay above the threshold before the alert is raised.'),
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
