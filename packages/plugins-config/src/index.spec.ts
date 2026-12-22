import { Logger } from '@nestjs/common';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { installed } from './__test__/installed.js';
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
    'HYDRAOS_PLUGIN_DB_LAYER',
    'HYDRAOS_PLUGIN_LAYER_SNAPSHOT',
    'HYDRAOS_PLUGIN_MANAGEMENT',
    'HYDRAOS_PLUGIN_MANAGED_EDITION_ENABLED',
    'HYDRAOS_PLUGIN_UFM_ENABLED',
    'HYDRAOS_PLUGIN_PRECEDENCE_ENABLED',
    'HYDRAOS_PLUGIN_PRECEDENCE_SETTINGS',
    ...Object.keys(process.env).filter((name) => name.startsWith('HYDRAOS_PLUGIN_') && name !== 'HYDRAOS_PLUGIN_ROOT'),
  ]),
];

const MANAGED_PRESET = '@hydrahost/managed-edition/preset';

const ownPackageSchema = z.object({
  dependencies: z.record(z.string()).default({}),
  optionalDependencies: z.record(z.string()).default({}),
});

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
      management: 'off',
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
      databaseOnly: new Set(),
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
      management: 'off',
      plugins: [],
      bind: [],
      preferLists: [],
      grants: [],
      chain: [{ spec: '@acme/base-preset', file: '/opt/node_modules/@acme/base-preset/preset.json', version: '2.0.0' }],
      layers: [],
      databaseOnly: new Set(),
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

describe('the database layer', () => {
  const WEBVM = '@hydrahost/plugin-webvm-terminal';
  const layer = { plugins: [{ package: WEBVM, enabled: false, settings: {} }], bind: {}, prefer: {}, grants: {} };

  function snapshot(content: string): string {
    const file = join(mkdtempSync(join(configDir, 'snapshot-')), 'layer.json');
    writeFileSync(file, content);
    return file;
  }

  it('loads the static layers as before when no variable names a snapshot', async () => {
    const { mod, enabled, logs } = await loadIndex({});
    const withManagement = await loadIndex({ HYDRAOS_PLUGIN_MANAGEMENT: 'full' });

    expect(mod.pluginManagement).toBe('off');
    expect(mod.databaseLayerRevision).toBeUndefined();
    expect(mod.pluginStatus.configLayers.map((entry) => entry.kind)).not.toContain('database');
    expect(logs.filter((line) => line.includes('database layer'))).toEqual([]);
    expect(withManagement.mod.pluginManagement).toBe('full');
    expect(withManagement.mod.databaseLayerRevision).toBeUndefined();
    expect(withManagement.enabled).toEqual(enabled);
    expect(withManagement.mod.pluginStatus.configLayers).toEqual(mod.pluginStatus.configLayers);
  });

  it('merges the snapshot and reports its revision when management is on', async () => {
    const file = snapshot(JSON.stringify({ revision: 9, layer }));
    const { mod, enabled, logs } = await loadIndex({
      HYDRAOS_PLUGIN_MANAGEMENT: 'config',
      HYDRAOS_PLUGIN_LAYER_SNAPSHOT: file,
    });

    expect(enabled['webvm-terminal']).toBe(false);
    expect(mod.databaseLayerRevision).toBe(9);
    expect(mod.layerSnapshotRead).toBe(true);
    expect(mod.pluginStatus.databaseRevision).toBe(9);
    expect(mod.pluginStatus.configLayers.at(-1)).toEqual({ kind: 'database', spec: 'database' });
    expect(mod.pluginStatus.plugins.find((row) => row.id === 'webvm-terminal')).toMatchObject({
      reason: 'layer-off',
      layer: 'database',
    });
    expect(logs).toContain('plugin config database layer: revision 9');
  });

  it('reports a marker as read, with no revision and no database layer', async () => {
    const file = snapshot(JSON.stringify({ revision: null }));
    const baseline = await loadIndex({ HYDRAOS_PLUGIN_MANAGEMENT: 'config' });
    const { mod, enabled, logs } = await loadIndex({
      HYDRAOS_PLUGIN_MANAGEMENT: 'config',
      HYDRAOS_PLUGIN_LAYER_SNAPSHOT: file,
    });

    expect(mod.layerSnapshotRead).toBe(true);
    expect(mod.databaseLayerRevision).toBeUndefined();
    expect(enabled).toEqual(baseline.enabled);
    expect(mod.pluginStatus.configLayers.map((entry) => entry.kind)).not.toContain('database');
    expect(logs.filter((line) => line.includes('database layer'))).toEqual([]);
  });

  it('reports no snapshot read when the file does not exist or the layer is not read', async () => {
    const missing = join(configDir, 'no-such-snapshot.json');
    const absent = await loadIndex({ HYDRAOS_PLUGIN_MANAGEMENT: 'config', HYDRAOS_PLUGIN_LAYER_SNAPSHOT: missing });
    const off = await loadIndex({ HYDRAOS_PLUGIN_LAYER_SNAPSHOT: snapshot(JSON.stringify({ revision: null })) });

    expect(absent.mod.layerSnapshotRead).toBe(false);
    expect(off.mod.layerSnapshotRead).toBe(false);
  });

  it('checks a layer to the status that the boot gives its snapshot', async () => {
    const file = snapshot(JSON.stringify({ revision: 9, layer }));
    const { mod } = await loadIndex({
      HH_FORCE_BOSS: 'true',
      HYDRAOS_PLUGIN_MANAGEMENT: 'config',
      HYDRAOS_PLUGIN_LAYER_SNAPSHOT: file,
    });
    const { databaseRevision, ...booted } = mod.pluginStatus;
    const result = mod.checkPluginsConfig({ layer: mod.pluginLayerDocumentSchema.parse(layer) });

    expect(databaseRevision).toBe(9);
    expect(result).toEqual({ ok: true, errors: [], warnings: expect.any(Array), status: booted });
  });

  it('does not open the snapshot when management is off', async () => {
    const file = snapshot('not json');
    const baseline = await loadIndex({});
    const { mod, enabled } = await loadIndex({ HYDRAOS_PLUGIN_LAYER_SNAPSHOT: file, HYDRAOS_PLUGIN_DB_LAYER: 'bad' });

    expect(mod.databaseLayerRevision).toBeUndefined();
    expect(enabled).toEqual(baseline.enabled);
  });

  it('does not open the snapshot when HYDRAOS_PLUGIN_DB_LAYER is off', async () => {
    const file = snapshot('not json');
    const { mod } = await loadIndex({
      HYDRAOS_PLUGIN_MANAGEMENT: 'config',
      HYDRAOS_PLUGIN_LAYER_SNAPSHOT: file,
      HYDRAOS_PLUGIN_DB_LAYER: 'off',
    });

    expect(mod.pluginManagement).toBe('config');
    expect(mod.databaseLayerRevision).toBeUndefined();
  });

  it('stops the load on a snapshot that is not valid, when management is on', async () => {
    const file = snapshot('not json');
    const env = { HYDRAOS_PLUGIN_MANAGEMENT: 'config', HYDRAOS_PLUGIN_LAYER_SNAPSHOT: file };

    await expect(loadIndex(env)).rejects.toThrow(`Invalid plugin layer snapshot ${file}: not valid JSON`);
    await expect(loadIndex(env)).rejects.toThrow('Set HYDRAOS_PLUGIN_DB_LAYER=off to start without it.');
  });

  it('boots with no layer when the snapshot file does not exist', async () => {
    const { mod } = await loadIndex({
      HYDRAOS_PLUGIN_MANAGEMENT: 'config',
      HYDRAOS_PLUGIN_LAYER_SNAPSHOT: join(configDir, 'absent.json'),
    });

    expect(mod.databaseLayerRevision).toBeUndefined();
  });
});

describe('the database layer against an operator root', () => {
  const PRECEDENCE = '@fixture/plugin-precedence';
  const GATED = '@fixture/plugin-gated';
  const GHOST = '@fixture/plugin-ghost';
  const roots: string[] = [];

  afterEach(() => {
    for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function fixtureRoot(): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'plugins-config-layer-')));
    roots.push(dir);
    const files: Record<string, string> = {
      'package.json': JSON.stringify({
        name: 'operator-root',
        private: true,
        dependencies: { [PRECEDENCE]: '1.0.0', [GATED]: '1.0.0' },
      }),
      [`node_modules/${PRECEDENCE}/package.json`]: JSON.stringify({
        name: PRECEDENCE,
        version: '1.0.0',
        main: 'index.js',
        hydraos: { id: 'precedence', backend: '.' },
      }),
      [`node_modules/${PRECEDENCE}/index.js`]:
        "const { z } = require('zod');\nmodule.exports = { id: 'precedence', version: '1.0.0', configSchema: z.object({ region: z.string().default('base') }) };\n",
      [`node_modules/${GATED}/package.json`]: JSON.stringify({
        name: GATED,
        version: '1.0.0',
        main: 'index.js',
        hydraos: { id: 'gated', backend: '.', enable: 'when-configured' },
      }),
      [`node_modules/${GATED}/index.js`]:
        "const { z } = require('zod');\nmodule.exports = { id: 'gated', version: '1.0.0', configSchema: z.object({ token: z.string().min(1) }), allowedGates: ['test.gate'] };\n",
    };
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    return dir;
  }

  function env(layer: Record<string, unknown>, extra: Record<string, string> = {}): Record<string, string> {
    const root = fixtureRoot();
    const file = join(root, 'layer.json');
    writeFileSync(file, JSON.stringify({ revision: 4, layer }));
    return {
      HH_FORCE_BOSS: 'true',
      HYDRAOS_PLUGIN_ROOT: root,
      HYDRAOS_PLUGIN_MANAGEMENT: 'config',
      HYDRAOS_PLUGIN_LAYER_SNAPSHOT: file,
      ...extra,
    };
  }

  const document = (plugins: unknown[], rest: Record<string, unknown> = {}): Record<string, unknown> => ({
    plugins,
    bind: {},
    prefer: {},
    grants: {},
    ...rest,
  });
  const precedence = (enabled: boolean) => ({ package: PRECEDENCE, enabled, settings: { region: 'database' } });

  it('lets the environment overlay beat the database layer for enabled and for a setting', async () => {
    const layer = document([precedence(false)]);
    const database = await loadIndex(env(layer));
    const overlaid = await loadIndex(
      env(layer, {
        HYDRAOS_PLUGIN_PRECEDENCE_ENABLED: 'true',
        HYDRAOS_PLUGIN_PRECEDENCE_SETTINGS: '{"region":"env"}',
      }),
    );
    const settingsOf = (mod: typeof database.mod) =>
      mod.default.find((entry) => entry.plugin.id === 'precedence')?.settings;

    expect(database.enabled.precedence).toBe(false);
    expect(settingsOf(database.mod)).toEqual({ region: 'database' });
    expect(overlaid.enabled.precedence).toBe(true);
    expect(settingsOf(overlaid.mod)).toEqual({ region: 'env' });
  });

  it('skips a database entry with enabled false for a package that is not installed, with one warning', async () => {
    const { enabled, warnings } = await loadIndex(env(document([{ package: GHOST, enabled: false, settings: {} }])));

    expect(enabled.precedence).toBe(true);
    expect(warnings.filter((line) => line.includes(GHOST))).toEqual([
      `${GHOST} is listed in the database layer with enabled false but is not installed; the entry is skipped`,
    ]);
  });

  it.each([
    ['enabled true', { package: GHOST, enabled: true, settings: {} }],
    ['no enabled', { package: GHOST, settings: {} }],
  ])('still fails on a database entry with %s for a package that is not installed', async (_name, entry) => {
    const failure = loadIndex(env(document([entry])));

    await expect(failure).rejects.toThrow(`${GHOST} is listed in database but is not installed`);
    await expect(failure).rejects.toThrow('Revision 4 of the database layer causes this error.');
    await expect(failure).rejects.toThrow('Set HYDRAOS_PLUGIN_DB_LAYER=off to start without it.');
  });

  it('names the layer revision when the settings of an enabled plugin are invalid', async () => {
    const failure = loadIndex(env(document([{ package: GATED, enabled: true, settings: { token: '' } }])));

    await expect(failure).rejects.toThrow('Plugin "gated" config validation failed');
    await expect(failure).rejects.toThrow('Revision 4 of the database layer causes this error.');
  });

  it('logs the config load one time when the database layer fails the boot', async () => {
    await expect(
      loadIndex(env(document([{ package: GATED, enabled: true, settings: { token: '' } }]))),
    ).rejects.toThrow('Revision 4 of the database layer causes this error.');

    const lines = [...vi.mocked(Logger.prototype.log).mock.calls, ...vi.mocked(Logger.prototype.warn).mock.calls].map(
      ([message]) => String(message),
    );
    expect(lines.filter((line) => line.startsWith('plugin config database layer: revision'))).toHaveLength(1);
    expect(lines.filter((line) => line.startsWith('operator root'))).toHaveLength(1);
    expect(lines.filter((line) => line.includes('HH_FORCE_BOSS'))).toHaveLength(1);
  });

  it('adds no database layer hint when the environment overlay supplies the invalid setting', async () => {
    const failure = await loadIndex(
      env(document([precedence(true)]), { HYDRAOS_PLUGIN_PRECEDENCE_SETTINGS: '{"region":5}' }),
    ).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(Error);
    expect(failure instanceof Error && failure.message).toContain('Plugin "precedence" config validation failed');
    expect(failure instanceof Error && failure.message).not.toContain('HYDRAOS_PLUGIN_DB_LAYER');
  });

  it('names the layer revision on a bind that the layer adds, and keeps the error class', async () => {
    const { mod } = await loadIndex(env(document([], { bind: { 'hydraos/geocoder/v1': 'ghost' } })));
    const failure = (): void => mod.assertContractBindings();

    expect(failure).toThrow(mod.ContractBindingError);
    expect(failure).toThrow('Revision 4 of the database layer causes this error.');
  });

  it('names the layer revision on a gate that the layer enables and no layer grants', async () => {
    const { mod } = await loadIndex(env(document([{ package: GATED, settings: { token: 'set' } }])));
    const failure = (): void => mod.assertCapabilityGrants();

    expect(failure).toThrow(mod.CapabilityGrantError);
    expect(failure).toThrow('Revision 4 of the database layer causes this error.');
  });
});
