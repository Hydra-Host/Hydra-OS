import { defineContract, defineManifest } from '@hydrahost/plugin-sdk';

import { DEVICE_ALIASES_CONTRACT } from './aliases';
import { LENDER_DEVICE_ACCESS_CONTRACT } from './lender-access';

export type { LenderDeviceAccess } from './lender-access';

export const pluginManifest = defineManifest({
  id: 'device-monitoring',
  version: '0.1.0',
  defines: [defineContract({ id: DEVICE_ALIASES_CONTRACT, cardinality: 'many', runsOn: 'hub' })],
  optional: [DEVICE_ALIASES_CONTRACT, LENDER_DEVICE_ACCESS_CONTRACT],
});
