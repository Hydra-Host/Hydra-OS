import type { z } from 'zod';

import type { DeviceMonitoringConfigSchema } from './schemas';

declare module '@hydrahost/plugin-sdk' {
  interface PluginSettings {
    '@hydrahost/plugin-device-monitoring': z.input<typeof DeviceMonitoringConfigSchema>;
  }
}
