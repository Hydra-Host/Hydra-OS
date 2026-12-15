import { definePlugin } from '@hydrahost/plugin-sdk';

import { contractFragment } from './contract';
import { pluginManifest } from './manifest';
import { DeviceMonitoringConfigSchema } from './schemas';

export type { LenderDeviceAccess } from './lender-access';

export const deviceMonitoringManifest = definePlugin({
  ...pluginManifest,
  dataAccess: 'full',
  backendModule: () => import('./backend'),
  contract: contractFragment,
  configSchema: DeviceMonitoringConfigSchema,
});

export default deviceMonitoringManifest;
