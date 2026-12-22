import pluginsConfig, {
  assertCapabilityGrants,
  assertContractBindings,
  capabilityGrants,
  contractBindings,
  databaseLayerRevision,
  layerSnapshotRead,
  parseDbLayerSwitch,
  pluginManagement,
} from '@hydrahost/plugins-config';

import { checkLayerSnapshot } from './plugin-layer-preflight';
import { applyEnabledPluginMigrations } from './plugin-migrations';

export interface HubPreflightOptions {
  applyPluginMigrations: boolean;
}

export async function runHubPreflight(options: HubPreflightOptions): Promise<void> {
  assertContractBindings(contractBindings);
  assertCapabilityGrants(capabilityGrants);
  await checkLayerSnapshot(
    {
      management: pluginManagement,
      switchValue: parseDbLayerSwitch(process.env),
      snapshotRevision: databaseLayerRevision,
      snapshotRead: layerSnapshotRead,
    },
    process.env.DATABASE_URL,
  );
  // before Nest builds any module: a plugin hook, onModuleInit included, may read the plugin's own tables.
  if (options.applyPluginMigrations) await applyEnabledPluginMigrations(pluginsConfig);
}
