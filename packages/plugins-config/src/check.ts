import { createRequire } from 'node:module';

import { assemblePluginsConfig, staticallyDisabled } from './assemble.js';
import { pluginCandidates } from './candidates.js';
import { discoverPackages } from './discover.js';
import { aliasForceBoss, FORCE_BOSS_LABELS } from './edition-env.js';
import { DATABASE_LAYER_SPEC, errorMessage } from './hydraos-config.js';
import type { PluginLayerDocument } from './layer-document.js';
import { databaseLayerHint } from './layer-snapshot.js';
import { assertContractBindings, ContractBindingError, type ContractBindingLogger } from './resolve-contracts.js';
import { assertCapabilityGrants, CapabilityGrantError } from './resolve-grants.js';
import type { PluginStatusReport } from './status.js';

// errors is on both arms: without strictNullChecks, as in the hub, !result.ok does not narrow the union
export type PluginCheckResult =
  | { ok: true; errors: string[]; warnings: string[]; status: PluginStatusReport }
  | { ok: false; errors: string[]; warnings: string[] };

const ownRequire = createRequire(import.meta.url);
const MANAGEMENT_OFF_ERROR = 'Plugin management is off, so the hub ignores the database layer';

// mirrors loadPluginsConfig and the boot asserts for a candidate layer. No layer changes what assertHubCopies
// reads, and a config problem is a result, never a throw.
export function checkPluginsConfig(options: {
  layer: PluginLayerDocument;
  env?: NodeJS.ProcessEnv;
  requireFn?: NodeJS.Require;
  revision?: number;
}): PluginCheckResult {
  const requireFn = options.requireFn ?? ownRequire;
  const raw = options.env ?? process.env;
  const env = aliasForceBoss(raw, (spec) => requireFn.resolve(spec));
  const run = (layer: PluginLayerDocument | undefined): PluginCheckResult => runCheck({ layer, env, raw, requireFn });
  const result = run(options.layer);
  if (result.ok || result.errors.includes(MANAGEMENT_OFF_ERROR) || !run(undefined).ok) return result;
  const hint = databaseLayerHint(options.revision);
  return { ...result, errors: result.errors.map((message) => `${message}\n${hint}`) };
}

function runCheck(options: {
  layer: PluginLayerDocument | undefined;
  env: NodeJS.ProcessEnv;
  raw: NodeJS.ProcessEnv;
  requireFn: NodeJS.Require;
}): PluginCheckResult {
  const { layer, env, raw, requireFn } = options;
  const warnings: string[] = [];
  const logger: ContractBindingLogger = { warn: (message) => void warnings.push(message), log: () => undefined };
  try {
    const { config, candidates } = pluginCandidates({ env, requireFn, logger, databaseLayer: layer });
    if (layer !== undefined && !config.layers.some((entry) => entry.file === DATABASE_LAYER_SPEC)) {
      // a pass here would be for the static layers alone
      return { ok: false, errors: [MANAGEMENT_OFF_ERROR], warnings };
    }
    const packages = discoverPackages({ ...candidates, staticallyDisabled: staticallyDisabled(config, env) });
    const registry = assemblePluginsConfig({
      packages,
      config,
      env,
      logger,
      ...(env === raw ? {} : { overlayLabels: FORCE_BOSS_LABELS }),
    });
    assertContractBindings(registry.contracts, logger);
    assertCapabilityGrants(registry.grants, logger);
    return { ok: true, errors: [], warnings, status: registry.status };
  } catch (error) {
    return { ok: false, errors: errorsOf(error), warnings };
  }
}

function errorsOf(error: unknown): string[] {
  if (error instanceof ContractBindingError || error instanceof CapabilityGrantError) {
    return error.problems.map((problem) => problem.message);
  }
  return [errorMessage(error)];
}
