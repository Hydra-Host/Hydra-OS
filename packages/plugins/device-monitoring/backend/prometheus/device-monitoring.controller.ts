import { Controller } from '@nestjs/common';
import { TsRestHandler, tsRestHandler } from '@ts-rest/nest';

import { contractFragment } from '../../contract';
import { DeviceMonitoringService } from './device-monitoring.service';

@Controller()
export class DeviceMonitoringController {
  constructor(private readonly service: DeviceMonitoringService) {}

  @TsRestHandler(contractFragment.listMonitorableDevices)
  listMonitorableDevices() {
    return tsRestHandler(contractFragment.listMonitorableDevices, async () => {
      const body = await this.service.listMonitorableDevices();
      return { status: 200, body };
    });
  }

  @TsRestHandler(contractFragment.listMonitorableDevicesPage)
  listMonitorableDevicesPage() {
    return tsRestHandler(contractFragment.listMonitorableDevicesPage, async ({ query }) => {
      const body = await this.service.listMonitorableDevicesPage(query);
      return { status: 200, body };
    });
  }

  @TsRestHandler(contractFragment.getDeviceAvailableMetrics)
  getDeviceAvailableMetrics() {
    return tsRestHandler(contractFragment.getDeviceAvailableMetrics, async ({ params }) => {
      const body = await this.service.getAvailableMetricsForDevice(params.deviceId);
      return { status: 200, body };
    });
  }

  @TsRestHandler(contractFragment.getDeviceMetrics)
  getDeviceMetrics() {
    return tsRestHandler(contractFragment.getDeviceMetrics, async ({ params, query }) => {
      const body = await this.service.queryDeviceMetrics(params.deviceId, {
        metricNames: toArray(query.metricNames),
        startTime: query.startTime,
        endTime: query.endTime,
        step: query.step,
      });
      return { status: 200, body };
    });
  }

  @TsRestHandler(contractFragment.listDeviceMetricNames)
  listDeviceMetricNames() {
    return tsRestHandler(contractFragment.listDeviceMetricNames, async ({ params, query }) => {
      const body = await this.service.listDeviceMetricNames(params.deviceId, query);
      return { status: 200, body };
    });
  }

  @TsRestHandler(contractFragment.listDeploymentMetricNames)
  listDeploymentMetricNames() {
    return tsRestHandler(contractFragment.listDeploymentMetricNames, async ({ params, query }) => {
      const body = await this.service.listDeploymentMetricNames(params.id, query);
      return { status: 200, body };
    });
  }

  @TsRestHandler(contractFragment.getDeploymentMetrics)
  getDeploymentMetrics() {
    return tsRestHandler(contractFragment.getDeploymentMetrics, async ({ params, query }) => {
      const body = await this.service.queryDeploymentMetrics(params.id, {
        metricNames: toArray(query.metricNames),
        startTime: query.startTime,
        endTime: query.endTime,
        step: query.step,
      });
      return { status: 200, body };
    });
  }
}

function toArray(value: string | string[] | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  return Array.isArray(value) ? value : [value];
}
