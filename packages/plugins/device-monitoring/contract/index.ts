import { API_PREFIX } from '@hydrahost/plugin-sdk';
import { initContract, type AppRouter } from '@ts-rest/core';

import {
  AvailableMetricsResponseSchema,
  DeviceMetricsQuerySchema,
  DeviceMonitoringDeploymentIdParamSchema,
  DeviceMonitoringDeviceIdParamSchema,
  DeviceMonitoringErrorSchema,
  MetricNamesPageSchema,
  MetricNamesQuerySchema,
  MonitorableDevicesPageSchema,
  MonitorableDevicesQuerySchema,
  MonitorableDevicesResponseSchema,
  PrometheusResponseSchema,
} from '../schemas';

const c = initContract();

const routes = {
  listMonitorableDevices: {
    method: 'GET',
    path: '/plugins/device-monitoring/devices',
    responses: {
      200: MonitorableDevicesResponseSchema,
      401: DeviceMonitoringErrorSchema,
      403: DeviceMonitoringErrorSchema,
    },
    summary: 'List devices the caller can monitor',
    description:
      'Returns devices the caller organization can query metrics for as supplier, active deployment customer, or associated lender. Requires device:read.',
    metadata: { visibility: 'public' as const },
  },
  listMonitorableDevicesPage: {
    method: 'GET',
    path: '/plugins/device-monitoring/devices/paged',
    query: MonitorableDevicesQuerySchema,
    responses: {
      200: MonitorableDevicesPageSchema,
      400: DeviceMonitoringErrorSchema,
      401: DeviceMonitoringErrorSchema,
      403: DeviceMonitoringErrorSchema,
    },
    summary: 'List devices the caller can monitor, paginated',
    description:
      'Paginated form of listMonitorableDevices with search on the device name and nickname. Returns the same devices: those the caller organization supplies, rents in an active deployment, or reaches as an associated lender. Requires device:read.',
    metadata: { visibility: 'public' as const },
  },
  getDeviceAvailableMetrics: {
    method: 'GET',
    path: '/plugins/device-monitoring/metrics/:deviceId/available',
    pathParams: DeviceMonitoringDeviceIdParamSchema,
    responses: {
      200: AvailableMetricsResponseSchema,
      400: DeviceMonitoringErrorSchema,
      401: DeviceMonitoringErrorSchema,
      403: DeviceMonitoringErrorSchema,
      503: DeviceMonitoringErrorSchema,
    },
    summary: 'List available metric names for a device',
    description:
      'Requires device:read. Returns Prometheus metric names currently recorded for the specified device, addressed the same ways as getDeviceMetrics. Access matches getDeviceMetrics, and a deployment name shared by several of the caller deployments is rejected with 400. Returns 503 when Thanos is not configured.',
    metadata: { visibility: 'public' as const },
  },
  getDeviceMetrics: {
    method: 'GET',
    path: '/plugins/device-monitoring/metrics/:deviceId',
    pathParams: DeviceMonitoringDeviceIdParamSchema,
    query: DeviceMetricsQuerySchema,
    responses: {
      200: PrometheusResponseSchema,
      400: DeviceMonitoringErrorSchema,
      401: DeviceMonitoringErrorSchema,
      403: DeviceMonitoringErrorSchema,
      503: DeviceMonitoringErrorSchema,
    },
    summary: 'Get metrics data for a specific device',
    description:
      'Requires device:read. Queries Prometheus/Thanos for time-series metrics for the specified device, addressed by UUID, internal name, an alias that an installed device-alias provider resolves, or the name or hostname of one of the caller active deployments; returned series carry that identifier as their hostname label. An unknown identifier is rejected exactly like an inaccessible device; a deployment name shared by several of the caller deployments is rejected with 400. Access is limited to the caller organization as supplier, active deployment customer, or associated lender. A window that ends before the caller rental of the device started is rejected with 400. Returns 503 when Thanos is not configured.',
    metadata: { visibility: 'public' as const },
  },
  listDeviceMetricNames: {
    method: 'GET',
    path: '/plugins/device-monitoring/devices/:deviceId/available-metrics',
    pathParams: DeviceMonitoringDeviceIdParamSchema,
    query: MetricNamesQuerySchema,
    responses: {
      200: MetricNamesPageSchema,
      400: DeviceMonitoringErrorSchema,
      401: DeviceMonitoringErrorSchema,
      403: DeviceMonitoringErrorSchema,
      503: DeviceMonitoringErrorSchema,
    },
    summary: 'List available metric names for a device, paginated',
    description:
      'Requires device:read. Paginated form of getDeviceAvailableMetrics, matching the brokkr-app route /api/v1/devices/:deviceId/available-metrics, which the hub ingress rewrites here. The device is addressed and authorized as in getDeviceMetrics. Returns 503 when Thanos is not configured.',
    metadata: { visibility: 'public' as const },
  },
  listDeploymentMetricNames: {
    method: 'GET',
    path: '/plugins/device-monitoring/deployments/:id/available-metrics',
    pathParams: DeviceMonitoringDeploymentIdParamSchema,
    query: MetricNamesQuerySchema,
    responses: {
      200: MetricNamesPageSchema,
      400: DeviceMonitoringErrorSchema,
      401: DeviceMonitoringErrorSchema,
      403: DeviceMonitoringErrorSchema,
      503: DeviceMonitoringErrorSchema,
    },
    summary: 'List available metric names for a deployment, paginated',
    description:
      'Requires device:read. Paginated metric names for the device of an active deployment, matching the brokkr-app route /api/v1/deployments/:id/available-metrics, which the hub ingress rewrites here. The caller must be able to monitor that device; an unknown, ended, or inaccessible deployment is rejected with 403. Returns 503 when Thanos is not configured.',
    metadata: { visibility: 'public' as const },
  },
  getDeploymentMetrics: {
    method: 'GET',
    path: '/plugins/device-monitoring/deployments/:id/metrics',
    pathParams: DeviceMonitoringDeploymentIdParamSchema,
    query: DeviceMetricsQuerySchema,
    responses: {
      200: PrometheusResponseSchema,
      400: DeviceMonitoringErrorSchema,
      401: DeviceMonitoringErrorSchema,
      403: DeviceMonitoringErrorSchema,
      503: DeviceMonitoringErrorSchema,
    },
    summary: 'Get metrics data for a deployment',
    description:
      'Requires device:read. Queries Prometheus/Thanos for the device of an active deployment, matching the brokkr-app route /api/v1/deployments/:id/metrics, which the hub ingress rewrites here. Returned series carry the device UUID as their hostname label. The caller must be able to monitor that device; an unknown, ended, or inaccessible deployment is rejected with 403, and the caller rental window applies as in getDeviceMetrics. Returns 503 when Thanos is not configured.',
    metadata: { visibility: 'public' as const },
  },
} satisfies AppRouter;

export const contractFragment = c.router(routes, { pathPrefix: API_PREFIX });
