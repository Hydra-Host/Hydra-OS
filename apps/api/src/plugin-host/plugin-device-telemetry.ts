import type { PluginDeviceTelemetry } from '@hydrahost/plugin-sdk';
import type { DeviceTelemetrySync } from '@repo/lifecycle';

import { deniedPluginToken } from './plugin-db-proxies';

export function deniedDeviceTelemetry(pluginId: string): PluginDeviceTelemetry {
  return deniedPluginToken(
    `Plugin "${pluginId}" injects PLUGIN_DEVICE_TELEMETRY without dataAccess: 'full' in its manifest and the db:full grant`,
  );
}

export function createPluginDeviceTelemetry(sync: DeviceTelemetrySync): PluginDeviceTelemetry {
  return {
    markDirty: (deviceIds, options) => sync.markDirty(deviceIds, options),
    markManufacturerDirty: (manufacturerId) => sync.markManufacturerDirty(manufacturerId),
    markModelDirty: (deviceModelId) => sync.markModelDirty(deviceModelId),
    deleteModel: (deviceModelId, remove) => sync.deleteModel(deviceModelId, remove),
  };
}
