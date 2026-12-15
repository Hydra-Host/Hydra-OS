import { Module } from '@nestjs/common';

import { DeviceMonitoringProxyController } from './prometheus/device-monitoring-proxy.controller';
import { DeviceMonitoringController } from './prometheus/device-monitoring.controller';
import { DEVICE_MONITORING_ADAPTER, DeviceMonitoringService } from './prometheus/device-monitoring.service';
import { MonitoringApiKeyGuard } from './prometheus/monitoring-api-key.guard';
import { PrometheusProxyAdapter } from './prometheus/prometheus-proxy.adapter';

@Module({
  controllers: [DeviceMonitoringController, DeviceMonitoringProxyController],
  providers: [
    DeviceMonitoringService,
    PrometheusProxyAdapter,
    MonitoringApiKeyGuard,
    { provide: DEVICE_MONITORING_ADAPTER, useExisting: PrometheusProxyAdapter },
  ],
})
export class DeviceMonitoringModule {}
