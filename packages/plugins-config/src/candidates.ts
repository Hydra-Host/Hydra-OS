import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { type CandidateOptions, dependencyNames, type PluginLoadLogger } from './discover.js';
import { type DatabaseLayerOption, findUp, type LoadedHydraosConfig, loadHydraosConfig } from './hydraos-config.js';
import { openOperatorRoot, pluginRootDir } from './operator-root.js';
import { SHARED_PACKAGES, SHARED_SCOPES } from './shared.js';

const ownRequire = createRequire(import.meta.url);

export function pluginCandidates(options: {
  env: NodeJS.ProcessEnv;
  cwd?: string;
  requireFn: NodeJS.Require;
  logger: PluginLoadLogger;
  databaseLayer?: DatabaseLayerOption;
}): { config: LoadedHydraosConfig; candidates: CandidateOptions } {
  const { env, cwd, requireFn, logger, databaseLayer } = options;
  const config = loadHydraosConfig({ cwd, env, requireFn, databaseLayer });
  const rootDir = pluginRootDir(env, findUp(dirname(fileURLToPath(import.meta.url)), 'pnpm-workspace.yaml'));
  const root = openOperatorRoot(rootDir, requireFn, { names: SHARED_PACKAGES, scopes: SHARED_SCOPES });
  return {
    config,
    candidates: {
      requireFn,
      dependencyNames: dependencyNames(ownRequire('../package.json')),
      listedPackages: config.plugins,
      disabledInDatabase: new Set(
        config.plugins
          .filter((entry) => entry.enabled === false && config.databaseOnly.has(entry.package))
          .map((entry) => entry.package),
      ),
      logger,
      root,
      rootDir,
    },
  };
}
