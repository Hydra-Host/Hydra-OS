import { Logger } from '@nestjs/common';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { type AssembledRegistry, assemblePluginsConfig } from './assemble.js';
import { discoverPackages } from './discover.js';
import { aliasForceBoss } from './edition-env.js';
import { type LoadedHydraosConfig, loadHydraosConfig } from './hydraos-config.js';
import type { CapabilityGrantTable } from './resolve-grants.js';

const requireFromHere = createRequire(import.meta.url);

const CONTROLLED = [
  ...new Set([
    'BASE_URL',
    'HH_FORCE_BOSS',
    'NOMAD_ADDR',
    'NOMAD_PLUGIN_ENABLED',
    'NOMAD_TOKEN',
    'UFM_PLUGIN_ENABLED',
    'WEBVM_TERMINAL_ENABLED',
    'HYDRAOS_BASE_PRESET',
    'HYDRAOS_PLUGIN_MANAGED_EDITION_ENABLED',
    'HYDRAOS_PLUGIN_UFM_ENABLED',
    ...Object.keys(process.env).filter((name) => name.startsWith('HYDRAOS_PLUGIN_') && name !== 'HYDRAOS_PLUGIN_ROOT'),
  ]),
];

const MANAGED_PRESET = '@hydrahost/managed-edition/preset';

const ownPackageSchema = z.object({
  dependencies: z.record(z.string()).default({}),
  optionalDependencies: z.record(z.string()).default({}),
});

function installed(name: string): boolean {
  try {
    requireFromHere.resolve(`${name}/package.json`);
    return true;
  } catch {
    return false;
  }
}

let configDir = '';

beforeAll(() => {
  configDir = mkdtempSync(join(tmpdir(), 'plugins-config-index-'));
  writeFileSync(join(configDir, 'hydraos.config.json'), JSON.stringify({ plugins: [] }));
});

afterAll(() => {
  rmSync(configDir, { recursive: true, force: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.doUnmock('./hydraos-config.js');
  vi.doUnmock('node:module');
});

function stubEnv(env: Record<string, string>): void {
  for (const name of CONTROLLED) vi.stubEnv(name, env[name]);
  vi.stubEnv('HYDRAOS_CONFIG', join(configDir, 'hydraos.config.json'));
  vi.stubEnv('HYDRAOS_PLUGIN_ROOT', env.HYDRAOS_PLUGIN_ROOT ?? join(configDir, 'no-operator-root'));
}

async function loadIndex(env: Record<string, string>) {
  stubEnv(env);
  vi.resetModules();
  const warnings: string[] = [];
  const logs: string[] = [];
  vi.spyOn(Logger.prototype, 'warn').mockImplementation((message: unknown) => {
    warnings.push(String(message));
  });
  vi.spyOn(Logger.prototype, 'log').mockImplementation((message: unknown) => {
    logs.push(String(message));
  });
  const mod = await import('./index.js');
  const entries: AssembledRegistry['entries'] = mod.default;
  const enabled = Object.fromEntries(entries.map((entry) => [entry.plugin.id, entry.enabled]));
  const deprecations = warnings.filter((line) => line.includes('HH_FORCE_BOSS'));
  return { mod, enabled, deprecations, warnings, logs };
}

function withLoadedConfig(config: LoadedHydraosConfig): void {
  vi.doMock('./hydraos-config.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('./hydraos-config.js')>()),
    loadHydraosConfig: () => config,
  }));
}

function withThrowingManagedEdition(): void {
  vi.doMock('node:module', async (importOriginal) => {
    const original = await importOriginal<typeof import('node:module')>();
    return {
      ...original,
      createRequire: (from: string | URL) => {
        const real = original.createRequire(from);
        return Object.assign((id: string): unknown => {
          if (id === '@hydrahost/managed-edition') throw new Error('managed edition broke\nat its entry');
          return real(id);
        }, real);
      },
    };
  });
}

describe('plugins-config index', () => {
  it('exports the assembled registry', async () => {
    const { mod } = await loadIndex({});
    const own = ownPackageSchema.parse(requireFromHere('../package.json'));
    const logger = { warn: () => undefined };
    const config = loadHydraosConfig({ env: process.env, requireFn: requireFromHere });
    const packages = discoverPackages({
      requireFn: requireFromHere,
      dependencyNames: [...Object.keys(own.dependencies), ...Object.keys(own.optionalDependencies)],
      listedPackages: [],
      logger,
    });
    const registry = assemblePluginsConfig({ packages, config, env: process.env, logger });

    expect(mod.default).toEqual(registry.entries);
    expect(mod.frontendKinds).toEqual(registry.frontendKinds);
    expect(mod.enabledFrontendPlugins).toEqual(registry.enabledFrontendPlugins);
    expect(mod.pluginStatus).toEqual(registry.status);
    expect(mod.contractBindings).toEqual(registry.contracts);
    expect(mod.pluginCapabilities).toEqual(registry.capabilities);
    expect(mod.capabilityGrants).toEqual(registry.grants);
    expect(mod.default.map((entry) => entry.plugin.id)).toContain('webvm-terminal');
  });

  it('exports assertCapabilityGrants and throws CapabilityGrantError on a fail-level problem', async () => {
    const { mod, logs } = await loadIndex({});
    const problem = { level: 'fail', code: 'G1', message: 'Plugin "foo" declares gate:x, and no layer grants it.' };
    const failing: CapabilityGrantTable = {
      rows: [],
      problems: [{ ...problem, level: 'fail' }],
      capabilities: new Map(),
    };

    expect(() => mod.assertCapabilityGrants(failing)).toThrow(mod.CapabilityGrantError);
    expect(() => mod.assertCapabilityGrants(failing)).toThrow(
      'capability grants failed (1 problem):\n  • Plugin "foo" declares gate:x, and no layer grants it.',
    );
    mod.assertCapabilityGrants({
      rows: [],
      problems: [{ ...problem, level: 'info', code: 'G3' }],
      capabilities: new Map(),
    });
    expect(logs).toContain(problem.message);
  });

  it('logs the binding rows through the plugins-config logger', async () => {
    const { mod, logs } = await loadIndex({});
    mod.assertContractBindings({
      rows: [
        {
          contract: 'hydraos/geocoder/v1',
          cardinality: 'one',
          runsOn: 'hub',
          provider: 'radar-geocoding',
          candidates: ['radar-geocoding'],
          reason: 'only-candidate',
          definedBy: 'hydraos',
          slots: [],
        },
      ],
      problems: [],
      configFile: undefined,
    });

    expect(logs).toContain('contract hydraos/geocoder/v1: radar-geocoding (only-candidate)');
  });

  it('logs the config file and the preset chain', async () => {
    const file = '/etc/hydraos/hydraos.config.json';
    withLoadedConfig({
      file,
      plugins: [],
      bind: [],
      preferLists: [],
      grants: [],
      chain: [
        { spec: file, file, version: undefined },
        { spec: '@acme/hydraos-preset', file: '/opt/node_modules/@acme/hydraos-preset/index.js', version: '1.2.0' },
        { spec: './base.json', file: '/etc/hydraos/base.json', version: undefined },
      ],
      layers: [],
    });
    const { logs } = await loadIndex({});
    expect(logs.filter((line) => line.includes('hydraos config'))).toEqual([
      `loaded hydraos config ${file}`,
      'hydraos config presets: @acme/hydraos-preset@1.2.0 (/opt/node_modules/@acme/hydraos-preset/index.js), ./base.json (/etc/hydraos/base.json)',
    ]);
  });

  it('logs the base preset when no operator file exists', async () => {
    withLoadedConfig({
      file: undefined,
      plugins: [],
      bind: [],
      preferLists: [],
      grants: [],
      chain: [{ spec: '@acme/base-preset', file: '/opt/node_modules/@acme/base-preset/preset.json', version: '2.0.0' }],
      layers: [],
    });
    const { logs } = await loadIndex({});
    expect(logs.filter((line) => line.includes('hydraos config'))).toEqual([
      'hydraos config presets: @acme/base-preset@2.0.0 (/opt/node_modules/@acme/base-preset/preset.json)',
    ]);
  });

  it('ignores NOMAD_PLUGIN_ENABLED and WEBVM_TERMINAL_ENABLED', async () => {
    const { enabled } = await loadIndex({
      NOMAD_PLUGIN_ENABLED: 'true',
      NOMAD_ADDR: 'https://nomad.example.test:4646',
      NOMAD_TOKEN: 'nomad-token',
      WEBVM_TERMINAL_ENABLED: 'false',
    });

    expect(enabled).toMatchObject({ nomad: false, 'webvm-terminal': true });
  });

  it.skipIf(!installed('@hydrahost/plugin-ufm'))('enables ufm only through HYDRAOS_PLUGIN_UFM_ENABLED', async () => {
    expect((await loadIndex({ UFM_PLUGIN_ENABLED: 'true' })).enabled).toMatchObject({ ufm: false });
    expect((await loadIndex({ HYDRAOS_PLUGIN_UFM_ENABLED: 'true' })).enabled).toMatchObject({ ufm: true });
  });

  const held = (spec: string): string => `/resolved/${spec}`;
  const absent = (spec: string): string => {
    throw new Error(`Cannot find module '${spec}'`);
  };

  it('maps HH_FORCE_BOSS to the internal BOSS preset when the install holds it', () => {
    expect(aliasForceBoss({ HH_FORCE_BOSS: 'true', HYDRAOS_BASE_PRESET: MANAGED_PRESET }, held)).toEqual({
      HH_FORCE_BOSS: 'true',
      HYDRAOS_PLUGIN_MANAGED_EDITION_ENABLED: 'false',
      HYDRAOS_BASE_PRESET: '@hydrahost/managed-edition/preset-boss',
    });
  });

  it('maps HH_FORCE_BOSS to the recommended preset when the install holds no internal preset', () => {
    expect(aliasForceBoss({ HH_FORCE_BOSS: 'true', HYDRAOS_BASE_PRESET: MANAGED_PRESET }, absent)).toEqual({
      HH_FORCE_BOSS: 'true',
      HYDRAOS_PLUGIN_MANAGED_EDITION_ENABLED: 'false',
      HYDRAOS_BASE_PRESET: '@hydrahost/preset-recommended',
    });
  });

  it('leaves the env alone when the managed-edition variable is set', () => {
    const env = { HH_FORCE_BOSS: 'true', HYDRAOS_PLUGIN_MANAGED_EDITION_ENABLED: 'true' };
    expect(aliasForceBoss(env, held)).toBe(env);
  });

  describe.skipIf(!installed('@hydrahost/managed-edition'))('managed edition switch', () => {
    const OPERATOR_POLICY_CONTRACT = 'hydraos/operator-policy/v1';

    function operatorPolicyRow(mod: Awaited<ReturnType<typeof loadIndex>>['mod']) {
      return mod.contractBindings.rows.find((row) => row.contract === OPERATOR_POLICY_CONTRACT);
    }

    it('treats HH_FORCE_BOSS as the managed-edition switch with a deprecation log', async () => {
      const { mod, enabled, deprecations } = await loadIndex({ HH_FORCE_BOSS: 'true' });

      expect(enabled).toMatchObject({ 'managed-edition': false, 'operator-hub': true });
      expect(operatorPolicyRow(mod)).toMatchObject({ provider: null, reason: 'owner-fallback' });
      expect(mod.pluginStatus.plugins.find((row) => row.id === 'managed-edition')).toMatchObject({
        enabled: false,
        reason: 'layer-off',
        layer: 'HH_FORCE_BOSS',
      });
      expect(deprecations).toHaveLength(1);
      expect(deprecations[0]).toContain('HYDRAOS_PLUGIN_MANAGED_EDITION_ENABLED=false');
    });

    it('replaces the managed base preset with the open base preset of the install under HH_FORCE_BOSS', async () => {
      const openPreset = installed('@hydrahost/managed-edition')
        ? '@hydrahost/managed-edition/preset-boss'
        : '@hydrahost/preset-recommended';
      const { mod, enabled, deprecations, logs } = await loadIndex({
        HH_FORCE_BOSS: 'true',
        HYDRAOS_BASE_PRESET: MANAGED_PRESET,
      });

      expect(enabled).toMatchObject({ 'managed-edition': false, 'operator-hub': true });
      expect(operatorPolicyRow(mod)).toMatchObject({ provider: null, reason: 'owner-fallback' });
      expect(logs.filter((line) => line.startsWith('hydraos config presets:'))).toEqual([
        expect.stringContaining(`hydraos config presets: ${openPreset}@`),
      ]);
      expect(logs.find((line) => line.startsWith('hydraos config presets:'))).toContain(
        '@hydrahost/preset-recommended@',
      );
      expect(deprecations).toEqual([
        `HH_FORCE_BOSS is deprecated; use HYDRAOS_PLUGIN_MANAGED_EDITION_ENABLED=false and HYDRAOS_BASE_PRESET=${openPreset}`,
      ]);
      expect(mod.capabilityGrants.problems.filter((problem) => problem.level === 'fail')).toEqual([]);
    });

    it('prefers HYDRAOS_PLUGIN_MANAGED_EDITION_ENABLED over HH_FORCE_BOSS', async () => {
      const { mod, enabled, deprecations, logs } = await loadIndex({
        HH_FORCE_BOSS: 'true',
        HYDRAOS_PLUGIN_MANAGED_EDITION_ENABLED: 'true',
        HYDRAOS_BASE_PRESET: MANAGED_PRESET,
      });

      expect(enabled).toMatchObject({ 'managed-edition': true, 'operator-hub': true });
      expect(operatorPolicyRow(mod)).toMatchObject({
        provider: 'managed-edition',
        reason: 'bind',
        layer: MANAGED_PRESET,
      });
      expect(logs).toContainEqual(
        expect.stringMatching(/^hydraos config presets: @hydrahost\/managed-edition\/preset@/),
      );
      expect(deprecations).toEqual([]);
    });

    it('keeps the operator-hub of the managed preset and fails the policy bindings when only managed-edition is disabled', async () => {
      const { mod, enabled } = await loadIndex({
        HYDRAOS_PLUGIN_MANAGED_EDITION_ENABLED: 'false',
        HYDRAOS_BASE_PRESET: MANAGED_PRESET,
      });

      expect(enabled).toMatchObject({ 'managed-edition': false, 'operator-hub': true });
      expect(() => mod.assertContractBindings(mod.contractBindings)).toThrow(`"${OPERATOR_POLICY_CONTRACT}"`);
    });

    it('boots BOSS under HH_FORCE_BOSS when managed-edition throws on load', async () => {
      withThrowingManagedEdition();
      const { mod, enabled, warnings, deprecations } = await loadIndex({
        HH_FORCE_BOSS: 'true',
        HYDRAOS_BASE_PRESET: MANAGED_PRESET,
      });
      const packageWarnings = warnings.filter(
        (line) => line.includes('@hydrahost/managed-edition') && !deprecations.includes(line),
      );

      expect(enabled).toMatchObject({ 'managed-edition': false, 'operator-hub': true });
      expect(operatorPolicyRow(mod)).toMatchObject({ provider: null, reason: 'owner-fallback' });
      expect(packageWarnings).toEqual([
        'Failed to load plugin @hydrahost/managed-edition: managed edition broke; the plugin is disabled, so boot continues without it',
      ]);
    });

    it('fails strict mode on a disabled managed-edition that throws on load', async () => {
      withThrowingManagedEdition();
      const { mod } = await loadIndex({ HH_FORCE_BOSS: 'true', HYDRAOS_BASE_PRESET: MANAGED_PRESET });

      expect(() => mod.loadPluginsConfig(undefined, { strict: true })).toThrow(
        /^Failed to load plugin @hydrahost\/managed-edition: managed edition broke$/,
      );
    });

    it('serves the core operator policy when managed-edition is disabled and the base preset is empty', async () => {
      const { mod, enabled } = await loadIndex({
        HYDRAOS_PLUGIN_MANAGED_EDITION_ENABLED: 'false',
        HYDRAOS_BASE_PRESET: '',
      });

      expect(enabled).toMatchObject({ 'managed-edition': false, 'operator-hub': true });
      expect(operatorPolicyRow(mod)).toMatchObject({ provider: null, reason: 'owner-fallback' });
      expect(() => mod.assertContractBindings(mod.contractBindings)).not.toThrow();
    });
  });
});

describe('the operator root', () => {
  const rootDirs: string[] = [];

  afterEach(() => {
    for (const dir of rootDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function operatorRoot(files: Record<string, string>): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'plugins-config-root-')));
    rootDirs.push(dir);
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    return dir;
  }

  const ROOT_PLUGIN = {
    'package.json': JSON.stringify({
      name: 'operator-root',
      private: true,
      dependencies: { '@fixture/plugin-root-cjs': '1.0.0' },
    }),
    'node_modules/@fixture/plugin-root-cjs/package.json': JSON.stringify({
      name: '@fixture/plugin-root-cjs',
      version: '1.0.0',
      main: 'index.js',
      hydraos: { id: 'root-cjs', backend: '.' },
    }),
    'node_modules/@fixture/plugin-root-cjs/index.js':
      "const { z } = require('zod');\nmodule.exports = { id: 'root-cjs', version: '1.0.0', configSchema: z.object({}) };\n",
  };

  it('enables a root plugin and logs the root', async () => {
    const dir = operatorRoot(ROOT_PLUGIN);
    const { enabled, logs } = await loadIndex({ HYDRAOS_PLUGIN_ROOT: dir });
    expect(enabled).toMatchObject({ 'root-cjs': true });
    expect(logs).toContain(`operator root ${dir}: 1 package(s)`);
  });

  it('fails boot when the root installs a shared package', async () => {
    const dir = operatorRoot({
      ...ROOT_PLUGIN,
      'node_modules/.pnpm/zod@3.25.76/node_modules/zod/package.json': '{}',
    });
    await expect(loadIndex({ HYDRAOS_PLUGIN_ROOT: dir })).rejects.toThrow(`operator root ${dir} installs zod`);
  });

  it('reads HYDRAOS_PLUGIN_ROOT as no plugin variable', async () => {
    const dir = operatorRoot(ROOT_PLUGIN);
    const { warnings } = await loadIndex({ HYDRAOS_PLUGIN_ROOT: dir });
    expect(warnings.filter((line) => line.includes('HYDRAOS_PLUGIN_ROOT'))).toEqual([]);
  });
});
