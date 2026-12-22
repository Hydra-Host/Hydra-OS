// assembly runs the contract resolver after the enable rule.
// packages are in-memory fixtures; the base preset case loads @hydrahost/preset-recommended for real.
import type { ContractDeclarations, HydraosPackageMeta } from '@hydrahost/plugin-sdk';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ZodTypeAny } from 'zod';

import { type AssembledRegistry, assemblePluginsConfig } from './assemble.js';
import type { DiscoveredPackage } from './discover.js';
import { type BindSetting, labelEntry, type LoadedHydraosConfig, loadHydraosConfig } from './hydraos-config.js';
import { ContractBindingError } from './resolve-contracts.js';

declare module '@hydrahost/plugin-sdk' {
  interface PluginContractImplementations {
    'acme/greeter/v1': { greet(): string };
  }
}

const requireLikeThePlugins = createRequire(import.meta.url);
const { z }: typeof import('zod') = requireLikeThePlugins('zod');

const OPERATOR_FILE = '/etc/hydraos/hydraos.config.json';
const GREETER = 'acme/greeter/v1';

class GreeterModule {}

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function pkg(
  id: string,
  contracts: ContractDeclarations,
  options: { enable?: HydraosPackageMeta['enable']; configSchema?: ZodTypeAny } = {},
): DiscoveredPackage {
  return {
    name: `@example/plugin-${id}`,
    meta: { id, backend: '.', enable: options.enable ?? true },
    version: '1.0.0',
    installedIn: 'plugins-config',
    usesRecords: false,
    manifest: {
      id,
      version: '1.0.0',
      backendModule: () => Promise.resolve(GreeterModule),
      ...(options.configSchema === undefined ? {} : { configSchema: options.configSchema }),
      ...contracts,
    },
  };
}

const owner = (options: Parameters<typeof pkg>[2] = {}): DiscoveredPackage =>
  pkg('acme', { defines: [{ id: GREETER, cardinality: 'one', runsOn: 'hub' }], provides: [GREETER] }, options);
const provider = (options: Parameters<typeof pkg>[2] = {}): DiscoveredPackage =>
  pkg('beta', { provides: [GREETER] }, options);

type ConfigEntry = Parameters<typeof labelEntry>[0];

function config(options: { plugins?: ConfigEntry[]; bind?: BindSetting[]; file?: string } = {}): LoadedHydraosConfig {
  const file = options.file ?? OPERATOR_FILE;
  return {
    file,
    management: 'off',
    plugins: (options.plugins ?? []).map((entry) => labelEntry(entry, file)),
    bind: options.bind ?? [],
    preferLists: [],
    grants: [],
    chain: [],
    layers: [],
    databaseOnly: new Set(),
  };
}

const bindBeta: BindSetting = { contract: GREETER, plugin: 'beta', layer: OPERATOR_FILE, basePreset: false };

function assemble(
  packages: DiscoveredPackage[],
  loaded: LoadedHydraosConfig = config(),
  env: NodeJS.ProcessEnv = {},
): AssembledRegistry {
  return assemblePluginsConfig({
    packages,
    config: loaded,
    env,
    logger: { warn: () => undefined, log: () => undefined },
    coreContracts: [],
  });
}

describe('contract bindings in assembly', () => {
  it('resolves the bindings of the enabled plugins', () => {
    expect(assemble([owner(), provider()], config({ bind: [bindBeta] })).contracts).toEqual({
      rows: [
        {
          contract: GREETER,
          cardinality: 'one',
          runsOn: 'hub',
          provider: 'beta',
          candidates: ['acme', 'beta'],
          reason: 'bind',
          layer: OPERATOR_FILE,
          definedBy: 'acme',
          slots: [],
        },
      ],
      problems: [],
      configFile: { path: OPERATOR_FILE, format: 'json' },
    });
  });

  it('keeps every candidate of a prefer list enabled and binds the one the list names first', () => {
    const registry = assemble([owner(), provider()], {
      ...config(),
      preferLists: [{ contract: GREETER, plugins: ['beta', 'acme'], layer: OPERATOR_FILE }],
    });
    expect(Object.fromEntries(registry.entries.map((entry) => [entry.plugin.id, entry.enabled]))).toEqual({
      acme: true,
      beta: true,
    });
    expect(registry.contracts.rows).toEqual([
      expect.objectContaining({ contract: GREETER, provider: 'beta', reason: 'prefer', layer: OPERATOR_FILE }),
    ]);
  });

  it.each<[string, DiscoveredPackage, LoadedHydraosConfig, NodeJS.ProcessEnv, string]>([
    [
      'the overlay',
      provider(),
      config({ bind: [bindBeta] }),
      { HYDRAOS_PLUGIN_BETA_ENABLED: 'false' },
      'HYDRAOS_PLUGIN_BETA_ENABLED disables it',
    ],
    [
      'the operator file',
      provider(),
      config({ bind: [bindBeta], plugins: [{ package: '@example/plugin-beta', enabled: false, settings: {} }] }),
      {},
      `${OPERATOR_FILE} disables it`,
    ],
    ['the hydraos key', provider({ enable: false }), config({ bind: [bindBeta] }), {}, 'its hydraos key disables it'],
    [
      'unparsed settings',
      provider({ enable: 'when-configured', configSchema: z.object({ token: z.string() }) }),
      config({ bind: [bindBeta] }),
      {},
      'it is not configured',
    ],
  ])('names %s as the reason a bound plugin is off', (_label, beta, loaded, env, why) => {
    expect(assemble([owner(), beta], loaded, env).contracts.problems).toEqual([
      {
        level: 'fail',
        code: 'B2',
        message: `bind in ${OPERATOR_FILE} sets "${GREETER}" to beta, which is not a candidate: ${why}. Candidates: acme`,
      },
    ]);
  });

  it('throws a declaration problem during assembly', () => {
    const broken = pkg('acme', { defines: [{ id: 'beta/greeter/v1', cardinality: 'one', runsOn: 'hub' }] });

    expect(() => assemble([broken])).toThrow(ContractBindingError);
  });

  it('records a TypeScript operator file', () => {
    const file = '/etc/hydraos/hydraos.config.ts';

    expect(assemble([owner()], config({ file })).contracts.configFile).toEqual({ path: file, format: 'ts' });
  });

  it('resolves the same table with the public base preset as with no base preset', () => {
    const dir = mkdtempSync(join(tmpdir(), 'plugins-config-contracts-'));
    roots.push(dir);
    const file = join(dir, 'hydraos.config.json');
    writeFileSync(file, JSON.stringify({ bind: { [GREETER]: 'beta' } }));
    const requireFn = createRequire(import.meta.url);
    const withPreset = loadHydraosConfig({
      cwd: dir,
      env: { HYDRAOS_CONFIG: file, HYDRAOS_BASE_PRESET: '@hydrahost/preset-recommended' },
      requireFn,
    });
    const without = loadHydraosConfig({ cwd: dir, env: { HYDRAOS_CONFIG: file }, requireFn });

    expect(withPreset.chain.map((layer) => layer.spec)).toEqual(['@hydrahost/preset-recommended', file]);
    expect(assemble([owner(), provider()], withPreset).contracts).toEqual(
      assemble([owner(), provider()], without).contracts,
    );
  });
});
