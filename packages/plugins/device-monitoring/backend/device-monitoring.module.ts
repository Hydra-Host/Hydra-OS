import { Module } from '@nestjs/common';

import { LiveGpuPowerAlertService } from './live-gpu-power/live-gpu-power-alert.service';
import { DeviceMonitoringProxyController } from './prometheus/device-monitoring-proxy.controller';
import { DeviceMonitoringController } from './prometheus/device-monitoring.controller';
import { DEVICE_MONITORING_ADAPTER, DeviceMonitoringService } from './prometheus/device-monitoring.service';
import { MonitoringApiKeyGuard } from './prometheus/monitoring-api-key.guard';
import { PrometheusProxyAdapter } from './prometheus/prometheus-proxy.adapter';

@Module({
  controllers: [DeviceMonitoringController, DeviceMonitoringProxyController],
  providers: [
    DeviceMonitoringService,
    LiveGpuPowerAlertService,
    PrometheusProxyAdapter,
    MonitoringApiKeyGuard,
    { provide: DEVICE_MONITORING_ADAPTER, useExisting: PrometheusProxyAdapter },
  ],
})
export class DeviceMonitoringModule {}
