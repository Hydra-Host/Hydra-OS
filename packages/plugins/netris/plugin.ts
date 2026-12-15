import { join } from 'path';

import { definePlugin } from '@hydrahost/plugin-sdk';

import { contractFragment } from './contract';
import { pluginManifest } from './manifest';
import { NetrisConfigSchema } from './schemas';

// Deliberately no `allowedGates`: provisioning hooks via the hydraos/sdn-provider/v1 contract, not a lifecycle gate.
export const netrisManifest = definePlugin({
  ...pluginManifest,
  schemaName: 'plugin_netris',
  dataAccess: 'full',
  migrationsDir: join(__dirname, '..', '..', 'database', 'migrations'),
  backendModule: () => import('./backend'),
  contract: contractFragment,
  configSchema: NetrisConfigSchema,
  routePolicy: { default: 'tenant' },
  permissions: [
    {
      resource: 'netris',
      action: 'read',
      description: 'View the Netris site and server cluster template mapped to each zone',
      audit: 'read-only',
    },
    {
      resource: 'netris',
      action: 'manage-mappings',
      description: 'Set or remove the Netris site and server cluster template mapped to a zone',
      audit: 'mutating',
    },
  ],
  roleGrants: {
    operator: ['netris:manage-mappings'],
  },
});

export default netrisManifest;
