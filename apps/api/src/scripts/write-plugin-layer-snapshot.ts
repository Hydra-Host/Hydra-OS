import { rmSync } from 'node:fs';

import { readStoredLayer, snapshotAction } from '../common/bootstrap/plugin-layer-preflight';
import { getErrorMessage } from '../common/error-utils';
import { readExtraCa } from './extra-ca';

type PluginsConfig = typeof import('@hydrahost/plugins-config');

function writeSnapshot(
  config: PluginsConfig,
  file: string,
  snapshot: Parameters<PluginsConfig['writeLayerSnapshot']>[1],
): void {
  try {
    config.writeLayerSnapshot(file, snapshot);
  } catch (error) {
    throw new Error(
      `Cannot write the plugin config snapshot ${file}, which HYDRAOS_PLUGIN_LAYER_SNAPSHOT names: ${getErrorMessage(error)}`,
    );
  }
}

// runs before each hub start: the config loader is synchronous and cannot query the database.
// prints revision numbers and paths only, never a setting value.
async function main(): Promise<void> {
  const file = process.env.HYDRAOS_PLUGIN_LAYER_SNAPSHOT?.trim() ?? '';
  if (file === '') {
    console.info('HYDRAOS_PLUGIN_LAYER_SNAPSHOT is not set: no plugin config snapshot to write');
    return;
  }
  // the registry must load from the static layers alone: a snapshot of an earlier start is not one
  delete process.env.HYDRAOS_PLUGIN_LAYER_SNAPSHOT;
  const config = await import('@hydrahost/plugins-config');
  const action = snapshotAction(config.pluginManagement, config.parseDbLayerSwitch(process.env));
  if (action === 'remove') {
    rmSync(file, { force: true });
    console.info('Plugin config database layer is off: no snapshot written');
    return;
  }
  const connectionString = process.env.DATABASE_URL?.trim() ?? '';
  if (connectionString === '') throw new Error('DATABASE_URL is required');
  const pinned = action === 'write-latest' ? null : action.pinned;
  const stored = await readStoredLayer(connectionString, pinned, readExtraCa());
  if (stored === null) {
    if (pinned !== null) {
      rmSync(file, { force: true });
      throw new Error(`HYDRAOS_PLUGIN_DB_LAYER pins plugin config revision ${pinned}, which does not exist`);
    }
    writeSnapshot(config, file, { revision: null });
    console.info(`No plugin config revision exists: wrote an empty snapshot marker to ${file}`);
    return;
  }
  const layer = config.pluginLayerDocumentSchema.safeParse(stored.document);
  if (!layer.success) {
    // the schema error can quote a setting value
    throw new Error(`Plugin config revision ${stored.revision} does not hold a valid layer document`);
  }
  writeSnapshot(config, file, { revision: stored.revision, layer: layer.data });
  console.info(`Wrote plugin config revision ${stored.revision} to ${file}`);
}

main().catch((error: unknown) => {
  console.error(getErrorMessage(error));
  process.exitCode = 1;
});
