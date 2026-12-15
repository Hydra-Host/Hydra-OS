import yaml from 'js-yaml';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  applyParamDefaults,
  BUNDLE_FILES,
  type BundleDocs,
  ParamsDocSchema,
  type ResolvedRun,
  ResolvedRunSchema,
  resolveRun,
  ScenarioManifestSchema,
  StepsDocSchema,
  upgradeScenarioDoc,
} from '@repo/local-lab-contract';

export const BUILTIN_ROOT = fileURLToPath(new URL('../../../../local-lab/scenarios/', import.meta.url));

const loadYaml = (text: string): unknown => upgradeScenarioDoc(yaml.load(text, { schema: yaml.CORE_SCHEMA }));

export function readBundleDocs(dir: string): BundleDocs {
  const read = (file: string) => readFileSync(join(dir, file), 'utf8');
  return {
    manifest: ScenarioManifestSchema.parse(loadYaml(read(BUNDLE_FILES.manifest))),
    params: ParamsDocSchema.parse(JSON.parse(read(BUNDLE_FILES.params))),
    steps: StepsDocSchema.parse(loadYaml(read(BUNDLE_FILES.steps))),
  };
}

export function resolveStepsOnly(dir: string, env: NodeJS.ProcessEnv): ResolvedRun {
  const docs = readBundleDocs(dir);
  const { id } = docs.manifest;
  if (docs.manifest.baseline.layers.length > 0)
    throw new Error(`bundle '${id}' carries a baseline; SIM_BUNDLE runs bundles without one`);
  if (docs.manifest.requires.controlCenter)
    throw new Error(`bundle ${id} needs the control center; SIM_BUNDLE runs steps only`);
  return resolveRun({
    runId: env.TEST_RUN_ID ?? `sim-bundle-${id}`,
    docs,
    params: applyParamDefaults(docs.params, {}),
    env: {
      os: process.platform === 'darwin' ? 'darwin' : 'linux',
      arch: process.arch,
      slot: Number.parseInt(env.SIM_SLOT ?? '0', 10),
    },
    resolveRoute: () => {
      throw new Error('SIM_BUNDLE runs no hub.request or lab.request steps');
    },
  });
}

function resolveBuiltin(id: string, env: NodeJS.ProcessEnv): ResolvedRun {
  const dir = join(BUILTIN_ROOT, id);
  if (!existsSync(join(dir, BUNDLE_FILES.manifest)))
    throw new Error(`no built-in bundle '${id}' under ${BUILTIN_ROOT}`);
  return resolveStepsOnly(dir, env);
}

export function loadResolvedRun(env: NodeJS.ProcessEnv = process.env): ResolvedRun {
  if (env.SIM_SCENARIO_RUN) return ResolvedRunSchema.parse(JSON.parse(readFileSync(env.SIM_SCENARIO_RUN, 'utf8')));
  if (env.SIM_BUNDLE) return resolveBuiltin(env.SIM_BUNDLE, env);
  throw new Error('set SIM_SCENARIO_RUN (a resolved run file) or SIM_BUNDLE (a built-in bundle id)');
}
