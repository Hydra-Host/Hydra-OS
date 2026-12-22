import { CAPABILITY_KINDS } from '@hydrahost/plugin-sdk';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import {
  findConfigFile,
  HYDRAOS_CONFIG_STEMS,
  loadHydraosConfig,
  loadHydraosLayer,
  mergeLayer,
  mergeSettings,
  type HydraosConfigEntry,
  type LoadedHydraosConfig,
} from './hydraos-config.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function workspace(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'hydraos-config-'));
  roots.push(root);
  for (const [path, content] of Object.entries(files)) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  return root;
}

function load(root: string, cwd: string = root, env: NodeJS.ProcessEnv = {}): LoadedHydraosConfig {
  return loadHydraosConfig({ cwd, env, requireFn: createRequire(join(root, 'index.js')) });
}

const fooEntry = { package: '@example/plugin-foo', enabled: false, settings: { level: 2 } };

function fooFrom(layer: string): HydraosConfigEntry {
  return { ...fooEntry, sources: { package: layer, enabled: layer, settings: { level: layer } } };
}

const BASE_PRESET_DIR = 'node_modules/@example/base-preset';

function basePreset(preset: unknown): Record<string, string> {
  return {
    [`${BASE_PRESET_DIR}/package.json`]: JSON.stringify({
      name: '@example/base-preset',
      version: '3.0.0',
      main: 'preset.json',
    }),
    [`${BASE_PRESET_DIR}/preset.json`]: JSON.stringify(preset),
  };
}

const BASE_ENV = { HYDRAOS_BASE_PRESET: '@example/base-preset' };

describe('findConfigFile', () => {
  it('finds hydraos.config.ts in the working directory', () => {
    const root = workspace({ 'hydraos.config.ts': 'export default { plugins: [] };\n' });
    expect(findConfigFile(root, {})).toBe(join(root, 'hydraos.config.ts'));
  });

  it('walks up to the directory that holds pnpm-workspace.yaml', () => {
    const root = workspace({ 'pnpm-workspace.yaml': '', 'hydraos.config.json': '{}', 'apps/api/package.json': '{}' });
    expect(findConfigFile(join(root, 'apps', 'api'), {})).toBe(join(root, 'hydraos.config.json'));
  });

  it('prefers the working directory over the workspace root', () => {
    const root = workspace({
      'pnpm-workspace.yaml': '',
      'hydraos.config.json': '{}',
      'apps/api/hydraos.config.json': '{}',
    });
    expect(findConfigFile(join(root, 'apps', 'api'), {})).toBe(join(root, 'apps', 'api', 'hydraos.config.json'));
  });

  it('returns undefined when neither directory has a config file', () => {
    const root = workspace({ 'pnpm-workspace.yaml': '', 'apps/api/package.json': '{}' });
    expect(findConfigFile(join(root, 'apps', 'api'), {})).toBeUndefined();
  });

  it('uses HYDRAOS_CONFIG over the working directory', () => {
    const root = workspace({ 'hydraos.config.json': '{}', 'config/custom.json': '{}' });
    expect(findConfigFile(root, { HYDRAOS_CONFIG: 'config/custom.json' })).toBe(join(root, 'config', 'custom.json'));
  });

  it('fails when HYDRAOS_CONFIG names a missing file', () => {
    const root = workspace({ 'hydraos.config.json': '{}' });
    expect(() => findConfigFile(root, { HYDRAOS_CONFIG: 'missing.json' })).toThrow('which does not exist');
  });

  it('fails when one directory holds two config files', () => {
    const root = workspace({ 'hydraos.config.json': '{}', 'hydraos.config.ts': 'export default {};\n' });
    expect(() => findConfigFile(root, {})).toThrow('hydraos.config.ts, hydraos.config.json');
  });

  it('names every config file when one directory holds more than two', () => {
    const root = workspace({
      'hydraos.config.json': '{}',
      'hydraos.config.js': 'module.exports = {};\n',
      'hydraos.config.ts': 'export default {};\n',
    });
    expect(() => findConfigFile(root, {})).toThrow(
      `3 hydraos config files in ${root}: hydraos.config.ts, hydraos.config.js, hydraos.config.json; keep one`,
    );
  });
});

describe('loadHydraosConfig', () => {
  it('loads .ts, .js and .json files to the same config', () => {
    const ts = workspace({
      'hydraos.config.ts': [
        'interface Entry { package: string; enabled: boolean; settings: { level: number } }',
        "const plugins: Entry[] = [{ package: '@example/plugin-foo', enabled: false, settings: { level: 2 } }];",
        'export default { plugins };',
        '',
      ].join('\n'),
    });
    const js = workspace({
      'hydraos.config.js': `module.exports = { plugins: [${JSON.stringify(fooEntry)}] };\n`,
    });
    const json = workspace({ 'hydraos.config.json': JSON.stringify({ plugins: [fooEntry] }) });
    expect(load(ts).plugins).toEqual([fooFrom(join(ts, 'hydraos.config.ts'))]);
    expect(load(js).plugins).toEqual([fooFrom(join(js, 'hydraos.config.js'))]);
    expect(load(json).plugins).toEqual([fooFrom(join(json, 'hydraos.config.json'))]);
  });

  it('loads a .ts file whose import resolves from its directory', () => {
    const root = workspace({
      'node_modules/fake-config/package.json': JSON.stringify({ name: 'fake-config', main: 'index.js' }),
      'node_modules/fake-config/index.js': 'exports.defineConfig = (config) => config;\n',
      'hydraos.config.ts': [
        "import { defineConfig } from 'fake-config';",
        `export default defineConfig({ plugins: [${JSON.stringify(fooEntry)}] });`,
        '',
      ].join('\n'),
    });
    expect(load(root).plugins).toEqual([fooFrom(join(root, 'hydraos.config.ts'))]);
  });

  it('explains an enum', () => {
    const root = workspace({ 'hydraos.config.ts': 'enum Mode { On }\nexport default { plugins: [] };\n' });
    expect(() => load(root)).toThrow('erasable syntax only');
  });

  it('explains top-level await', () => {
    const root = workspace({ 'hydraos.config.ts': 'await Promise.resolve();\nexport default { plugins: [] };\n' });
    expect(() => load(root)).toThrow('no top-level await');
  });

  it('explains ESM syntax under a commonjs package.json', () => {
    const root = workspace({
      'package.json': JSON.stringify({ type: 'commonjs' }),
      'hydraos.config.ts': 'export default { plugins: [] };\n',
    });
    expect(() => load(root)).toThrow('rename the file to .mts or .mjs');
  });

  it('explains an import the file cannot resolve', () => {
    const root = workspace({
      'hydraos.config.ts': "import { plugins } from 'not-installed-anywhere';\nexport default { plugins };\n",
    });
    expect(() => load(root)).toThrow('outside the hub tree, use hydraos.config.json');
  });

  it.each([
    ['hydraos.config.ts', '.ts'],
    ['hydraos.config.mts', '.mts'],
  ])('explains a Node without type stripping for %s', (stem, extension) => {
    const root = workspace({ [stem]: 'export default { plugins: [] };\n' });
    const requireFn = Object.assign(
      (): never => {
        throw Object.assign(new Error(`Unknown file extension "${extension}"`), { code: 'ERR_UNKNOWN_FILE_EXTENSION' });
      },
      createRequire(join(root, 'index.js')),
    );
    expect(() => loadHydraosConfig({ cwd: root, env: {}, requireFn })).toThrow(
      `this Node cannot load a ${extension} config; use Node 24.13.1 or newer`,
    );
  });

  it('rejects an unknown top-level key', () => {
    const root = workspace({ 'hydraos.config.json': JSON.stringify({ plugin: [] }) });
    expect(() => load(root)).toThrow("Unrecognized key(s) in object: 'plugin'");
  });

  it('rejects an unknown entry key', () => {
    const root = workspace({
      'hydraos.config.json': JSON.stringify({ plugins: [{ package: '@example/plugin-foo', settigns: {} }] }),
    });
    expect(() => load(root)).toThrow("Unrecognized key(s) in object: 'settigns'");
  });

  it('rejects a package listed twice in one file', () => {
    const root = workspace({
      'hydraos.config.json': JSON.stringify({
        plugins: [{ package: '@example/plugin-foo' }, { package: '@example/plugin-foo' }],
      }),
    });
    expect(() => load(root)).toThrow('is listed twice');
  });

  it('rejects a filesystem path as a package name', () => {
    const root = workspace({ 'hydraos.config.json': JSON.stringify({ plugins: [{ package: './plugin' }] }) });
    expect(() => load(root)).toThrow('must be a Node package name');
  });

  it('merges a preset and the file field by field', () => {
    const root = workspace({
      'base.json': JSON.stringify({ plugins: [{ package: '@hydrahost/plugin-hello-world', enabled: true }] }),
      'hydraos.config.json': JSON.stringify({
        extends: ['./base.json'],
        plugins: [{ package: '@hydrahost/plugin-hello-world', settings: { greeting: 'hi' } }],
      }),
    });
    expect(load(root).plugins).toEqual([
      {
        package: '@hydrahost/plugin-hello-world',
        enabled: true,
        settings: { greeting: 'hi' },
        sources: {
          package: join(root, 'hydraos.config.json'),
          enabled: './base.json',
          settings: { greeting: join(root, 'hydraos.config.json') },
        },
      },
    ]);
  });

  it('deep-merges settings objects and replaces arrays and scalars', () => {
    expect(
      mergeSettings(
        { nested: { keep: 1, change: 2 }, list: [1, 2], label: 'base', cleared: { inner: true } },
        { nested: { change: 3, add: 4 }, list: [3], label: 'top', cleared: null },
      ),
    ).toEqual({ nested: { keep: 1, change: 3, add: 4 }, list: [3], label: 'top', cleared: null });
  });

  it('leaves enabled unset when no layer sets it', () => {
    const root = workspace({
      'base.json': JSON.stringify({ plugins: [{ package: '@example/plugin-foo' }] }),
      'hydraos.config.json': JSON.stringify({
        extends: ['./base.json'],
        plugins: [{ package: '@example/plugin-foo', settings: { level: 1 } }],
      }),
    });
    const [entry] = load(root).plugins;
    expect(entry?.settings).toEqual({ level: 1 });
    expect(entry?.enabled).toBeUndefined();
  });

  it('resolves a relative extends path from the declaring file', () => {
    const root = workspace({
      'presets/more.json': JSON.stringify({ plugins: [{ package: '@example/plugin-c' }] }),
      'presets/base.json': JSON.stringify({ extends: ['./more.json'], plugins: [{ package: '@example/plugin-a' }] }),
      'hydraos.config.json': JSON.stringify({
        extends: ['./presets/base.json'],
        plugins: [{ package: '@example/plugin-b' }],
      }),
    });
    const loaded = load(root);
    expect(loaded.plugins.map((entry) => entry.package)).toEqual([
      '@example/plugin-c',
      '@example/plugin-a',
      '@example/plugin-b',
    ]);
    expect(loaded.chain.map((layer) => layer.file)).toEqual([
      join(root, 'hydraos.config.json'),
      join(root, 'presets', 'base.json'),
      join(root, 'presets', 'more.json'),
    ]);
  });

  it('lists the layers in merge order, lowest first, and keeps the chain in boot-log order', () => {
    const root = workspace({
      ...basePreset({ plugins: [] }),
      'presets/a1.json': JSON.stringify({}),
      'presets/a.json': JSON.stringify({ extends: ['./a1.json'] }),
      'presets/b.json': JSON.stringify({}),
      'hydraos.config.json': JSON.stringify({ extends: ['./presets/a.json', './presets/b.json'] }),
    });
    const file = join(root, 'hydraos.config.json');
    const loaded = load(root, root, BASE_ENV);
    expect(loaded.layers.map((layer) => layer.spec)).toEqual([
      '@example/base-preset',
      './a1.json',
      './presets/a.json',
      './presets/b.json',
      file,
    ]);
    expect(loaded.chain.map((layer) => layer.spec)).toEqual([
      '@example/base-preset',
      file,
      './presets/a.json',
      './a1.json',
      './presets/b.json',
    ]);
  });

  it('resolves a package preset and records its version in the chain', () => {
    const presetDir = 'node_modules/@example/hydraos-preset';
    const root = workspace({
      [`${presetDir}/package.json`]: JSON.stringify({
        name: '@example/hydraos-preset',
        version: '2.1.0',
        main: 'preset.js',
      }),
      [`${presetDir}/preset.js`]:
        "module.exports = { plugins: [{ package: '@example/plugin-foo', enabled: true }] };\n",
      'hydraos.config.json': JSON.stringify({ extends: ['@example/hydraos-preset'] }),
    });
    const loaded = load(root);
    expect(loaded.plugins).toEqual([
      {
        package: '@example/plugin-foo',
        enabled: true,
        settings: {},
        sources: { package: '@example/hydraos-preset', enabled: '@example/hydraos-preset', settings: {} },
      },
    ]);
    expect(loaded.chain).toEqual([
      { spec: join(root, 'hydraos.config.json'), file: join(root, 'hydraos.config.json'), version: undefined },
      {
        spec: '@example/hydraos-preset',
        file: realpathSync(join(root, presetDir, 'preset.js')),
        version: '2.1.0',
      },
    ]);
  });

  it('names a package preset that does not resolve', () => {
    const root = workspace({ 'hydraos.config.json': JSON.stringify({ extends: ['@example/missing-preset'] }) });
    expect(() => load(root)).toThrow(
      `preset @example/missing-preset in ${join(root, 'hydraos.config.json')} does not resolve`,
    );
  });

  it('rejects an absolute extends path', () => {
    const root = workspace({ 'hydraos.config.json': JSON.stringify({ extends: ['/etc/hydraos/base.json'] }) });
    expect(() => load(root)).toThrow('extends takes a package name or a relative path');
  });

  it('refuses a TypeScript preset under node_modules', () => {
    const root = workspace({
      'node_modules/ts-preset/package.json': JSON.stringify({ name: 'ts-preset', version: '1.0.0', main: 'preset.ts' }),
      'node_modules/ts-preset/preset.ts': 'export default { plugins: [] };\n',
      'hydraos.config.json': JSON.stringify({ extends: ['ts-preset'] }),
    });
    expect(() => load(root)).toThrow('presets under node_modules must be JavaScript');
  });

  it('fails on an extends cycle', () => {
    const root = workspace({
      'other.json': JSON.stringify({ extends: ['./hydraos.config.json'] }),
      'hydraos.config.json': JSON.stringify({ extends: ['./other.json'] }),
    });
    expect(() => load(root)).toThrow('extends cycle');
  });

  it('accepts and ignores a $schema key', () => {
    const root = workspace({
      'hydraos.config.json': JSON.stringify({ $schema: './hydraos.schema.json', plugins: [fooEntry] }),
    });
    expect(load(root).plugins).toEqual([fooFrom(join(root, 'hydraos.config.json'))]);
  });

  it('loads a file that has only extends', () => {
    const root = workspace({
      'base.json': JSON.stringify({ plugins: [fooEntry] }),
      'hydraos.config.json': JSON.stringify({ extends: ['./base.json'] }),
    });
    expect(load(root).plugins).toEqual([fooFrom('./base.json')]);
  });

  it('merges the base preset below the extends presets and lists it first in the chain', () => {
    const root = workspace({
      ...basePreset({
        plugins: [{ package: '@example/plugin-foo', enabled: false, settings: { level: 1, tier: 'base' } }],
      }),
      'presets/team.json': JSON.stringify({ plugins: [{ package: '@example/plugin-foo', settings: { level: 2 } }] }),
      'hydraos.config.json': JSON.stringify({
        extends: ['./presets/team.json'],
        plugins: [{ package: '@example/plugin-foo', enabled: true }],
      }),
    });
    const file = join(root, 'hydraos.config.json');
    const loaded = load(root, root, BASE_ENV);
    expect(loaded.plugins).toEqual([
      {
        package: '@example/plugin-foo',
        enabled: true,
        settings: { level: 2, tier: 'base' },
        sources: {
          package: file,
          enabled: file,
          settings: { level: './presets/team.json', tier: '@example/base-preset' },
        },
      },
    ]);
    expect(loaded.chain).toEqual([
      {
        spec: '@example/base-preset',
        file: realpathSync(join(root, BASE_PRESET_DIR, 'preset.json')),
        version: '3.0.0',
      },
      { spec: file, file, version: undefined },
      { spec: './presets/team.json', file: join(root, 'presets', 'team.json'), version: undefined },
    ]);
  });

  it('loads the base preset when no operator file exists', () => {
    const root = workspace(basePreset({ plugins: [fooEntry] }));
    const loaded = load(root, root, BASE_ENV);
    expect(loaded.file).toBeUndefined();
    expect(loaded.plugins).toEqual([fooFrom('@example/base-preset')]);
    expect(loaded.chain.map((layer) => layer.spec)).toEqual(['@example/base-preset']);
  });

  it('adds no layer for a blank HYDRAOS_BASE_PRESET', () => {
    const root = workspace({
      ...basePreset({ plugins: [fooEntry] }),
      'hydraos.config.json': JSON.stringify({ plugins: [] }),
    });
    expect(load(root, root, { HYDRAOS_BASE_PRESET: '  ' })).toEqual({
      file: join(root, 'hydraos.config.json'),
      management: 'off',
      plugins: [],
      bind: [],
      preferLists: [],
      grants: [],
      chain: [{ spec: join(root, 'hydraos.config.json'), file: join(root, 'hydraos.config.json'), version: undefined }],
      layers: [
        { spec: join(root, 'hydraos.config.json'), file: join(root, 'hydraos.config.json'), version: undefined },
      ],
      databaseOnly: new Set(),
    });
  });

  it('rejects a base preset that is not a package name', () => {
    const root = workspace({ 'preset.json': '{}' });
    expect(() => load(root, root, { HYDRAOS_BASE_PRESET: './preset.json' })).toThrow(
      'HYDRAOS_BASE_PRESET takes a package name, got ./preset.json',
    );
  });

  it('names a base preset that does not resolve', () => {
    const root = workspace({});
    expect(() => load(root, root, BASE_ENV)).toThrow(
      'preset @example/base-preset in HYDRAOS_BASE_PRESET does not resolve',
    );
  });
});

describe('bind and prefer', () => {
  it('lets the highest layer win for each contract and for each key', () => {
    const root = workspace({
      ...basePreset({
        bind: {
          'hydraos/geocoder/v1': 'radar-geocoding',
          'hydraos/east-west-fabric/v1': { ROCE: 'acme-roce', INFINIBAND: 'ufm' },
        },
        prefer: { 'hydraos/lead-capture/v1': ['hubspot-leads'] },
      }),
      'presets/team.json': JSON.stringify({ bind: { 'hydraos/east-west-fabric/v1': { INFINIBAND: 'acme-ib' } } }),
      'hydraos.config.json': JSON.stringify({
        extends: ['./presets/team.json'],
        bind: { 'hydraos/geocoder/v1': 'google-maps-geocoding' },
        prefer: { 'hydraos/lead-capture/v1': ['salesforce-leads', 'hubspot-leads'] },
      }),
    });
    const file = join(root, 'hydraos.config.json');
    const loaded = load(root, root, BASE_ENV);
    expect(loaded.bind).toEqual([
      {
        contract: 'hydraos/east-west-fabric/v1',
        key: 'ROCE',
        plugin: 'acme-roce',
        layer: '@example/base-preset',
        basePreset: true,
      },
      {
        contract: 'hydraos/east-west-fabric/v1',
        key: 'INFINIBAND',
        plugin: 'acme-ib',
        layer: './presets/team.json',
        basePreset: false,
      },
      { contract: 'hydraos/geocoder/v1', plugin: 'google-maps-geocoding', layer: file, basePreset: false },
    ]);
    expect(loaded.preferLists).toEqual([
      { contract: 'hydraos/lead-capture/v1', plugins: ['salesforce-leads', 'hubspot-leads'], layer: file },
    ]);
  });

  it('replaces every key of a contract with a plain bind from a higher layer', () => {
    const root = workspace({
      ...basePreset({ bind: { 'hydraos/east-west-fabric/v1': { ROCE: 'acme-roce', INFINIBAND: 'ufm' } } }),
      'hydraos.config.json': JSON.stringify({ bind: { 'hydraos/east-west-fabric/v1': 'ufm' } }),
    });
    const file = join(root, 'hydraos.config.json');
    expect(load(root, root, BASE_ENV).bind).toEqual([
      { contract: 'hydraos/east-west-fabric/v1', plugin: 'ufm', layer: file, basePreset: false },
    ]);
  });

  it('replaces a plain bind of a lower layer with a keyed bind', () => {
    const root = workspace({
      ...basePreset({ bind: { 'hydraos/east-west-fabric/v1': 'ufm' } }),
      'hydraos.config.json': JSON.stringify({ bind: { 'hydraos/east-west-fabric/v1': { INFINIBAND: 'acme-ib' } } }),
    });
    const file = join(root, 'hydraos.config.json');
    expect(load(root, root, BASE_ENV).bind).toEqual([
      { contract: 'hydraos/east-west-fabric/v1', key: 'INFINIBAND', plugin: 'acme-ib', layer: file, basePreset: false },
    ]);
  });

  it('rejects a bind key that is not a contract id', () => {
    const root = workspace({ 'hydraos.config.json': JSON.stringify({ bind: { geocoder: 'radar-geocoding' } }) });
    expect(() => load(root)).toThrow(
      'bind.geocoder: must be a contract id <owner>/<name>/v<major>, such as hydraos/geocoder/v1',
    );
  });

  it('rejects a bind key of a keyed contract that is not upper case', () => {
    const root = workspace({
      'hydraos.config.json': JSON.stringify({ bind: { 'hydraos/east-west-fabric/v1': { infiniband: 'ufm' } } }),
    });
    expect(() => load(root)).toThrow(
      'bind.hydraos/east-west-fabric/v1.infiniband: must be a key in upper case, such as INFINIBAND',
    );
  });

  it('unions grants across layers and keeps the lowest layer as the item source', () => {
    const root = workspace({
      ...basePreset({ grants: { a: ['gate:x'] } }),
      'hydraos.config.json': JSON.stringify({
        extends: ['@example/base-preset'],
        grants: { a: ['gate:x', 'db:full'], b: ['csp:https://c.example'] },
      }),
    });
    const file = join(root, 'hydraos.config.json');
    expect(load(root, root, BASE_ENV).grants).toEqual([
      { pluginId: 'a', item: 'gate:x', layer: '@example/base-preset' },
      { pluginId: 'a', item: 'db:full', layer: file },
      { pluginId: 'b', item: 'csp:https://c.example', layer: file },
    ]);
  });

  it('accepts a csp-staff grant', () => {
    const root = workspace({
      'hydraos.config.json': JSON.stringify({ grants: { a: ['csp-staff:https://s.example'] } }),
    });

    expect(load(root).grants).toEqual([
      { pluginId: 'a', item: 'csp-staff:https://s.example', layer: join(root, 'hydraos.config.json') },
    ]);
  });

  it('rejects a grant item without a known kind', () => {
    const root = workspace({ 'hydraos.config.json': JSON.stringify({ grants: { a: ['redis'] } }) });
    const kinds = `${CAPABILITY_KINDS.slice(0, -1).join(', ')} or ${CAPABILITY_KINDS.at(-1)}`;
    expect(() => load(root)).toThrow(
      `Invalid hydraos config ${join(root, 'hydraos.config.json')}:\n` +
        `  • grants.a.0: a grant item is <kind>:<value>, with kind ${kinds}`,
    );
  });
});

describe('mergeLayer', () => {
  it('records the layer that listed the package, set enabled and set each top-level settings key', () => {
    const merged = new Map<string, HydraosConfigEntry>();
    mergeLayer(merged, [
      {
        package: '@example/plugin-foo',
        enabled: false,
        settings: { region: 'eu', limits: { cpu: 1 } },
        sources: { package: 'base', enabled: 'base', settings: { region: 'base', limits: 'base' } },
      },
    ]);
    mergeLayer(merged, [
      {
        package: '@example/plugin-foo',
        settings: { limits: { memory: 2 } },
        sources: { package: 'top', settings: { limits: 'top' } },
      },
    ]);
    expect(merged.get('@example/plugin-foo')).toEqual({
      package: '@example/plugin-foo',
      enabled: false,
      settings: { region: 'eu', limits: { cpu: 1, memory: 2 } },
      sources: { package: 'top', enabled: 'base', settings: { region: 'base', limits: 'top' } },
    });
  });
});

describe('loadHydraosLayer', () => {
  it('reads a prefer record from a layer', () => {
    const root = workspace({
      'preset.json': JSON.stringify({
        plugins: [fooEntry],
        prefer: { 'hydraos/lead-capture/v1': ['hubspot-leads', 'salesforce-leads'] },
      }),
    });
    const layer = loadHydraosLayer(join(root, 'preset.json'), createRequire(join(root, 'index.js')));
    expect(layer.plugins).toEqual([fooFrom(join(root, 'preset.json'))]);
    expect(layer).not.toHaveProperty('prefer');
  });

  it.each([
    [
      'the operator file',
      { 'hydraos.config.json': JSON.stringify({ prefer: [['hubspot-leads', 'salesforce-leads']] }) },
      'hydraos.config.json',
    ],
    [
      'an extends preset',
      {
        'base.json': JSON.stringify({ prefer: [['hubspot-leads', 'salesforce-leads']] }),
        'hydraos.config.json': JSON.stringify({ extends: ['./base.json'] }),
      },
      'base.json',
    ],
  ])('rejects the pair form of prefer in %s', (_layer, files, failing) => {
    const root = workspace(files);
    expect(() => load(root)).toThrow(
      `Invalid hydraos config ${join(root, failing)}:\n  • prefer: prefer takes { "<contract id>": ["<plugin id>", …] }. ` +
        'The pair form [["a", "b"]] is gone: write one list per contract',
    );
  });
});

describe('HYDRAOS_CONFIG_STEMS', () => {
  it('matches the extensions that turbo hashes for every config input', () => {
    const turbo = readFileSync(fileURLToPath(new URL('../../../turbo.json', import.meta.url)), 'utf8');
    const globs = [...turbo.matchAll(/\$TURBO_ROOT\$\/hydraos\.config\.\{([^}]*)\}/g)].map((m) =>
      m[1].split(',').sort(),
    );
    const extensions = HYDRAOS_CONFIG_STEMS.map((stem) => stem.slice('hydraos.config.'.length)).sort();
    expect(globs).not.toHaveLength(0);
    for (const glob of globs) expect(glob).toEqual(extensions);
    expect(turbo).not.toContain('hydraos.config.*');
  });
});

describe('@hydrahost/preset-recommended', () => {
  it('resolves from plugins-config and adds no plugins and no pairs', () => {
    const requireFromPluginsConfig = createRequire(new URL('../package.json', import.meta.url));
    const loaded = loadHydraosConfig({
      cwd: workspace({}),
      env: { HYDRAOS_BASE_PRESET: '@hydrahost/preset-recommended' },
      requireFn: requireFromPluginsConfig,
    });
    const preset = '@hydrahost/preset-recommended';
    expect(loaded).toEqual({
      file: undefined,
      management: 'config',
      plugins: [],
      bind: [],
      preferLists: [],
      grants: [
        { pluginId: 'device-monitoring', item: 'db:full', layer: preset },
        { pluginId: 'netbird-zone-access', item: 'db:full', layer: preset },
        { pluginId: 'netris', item: 'db:full', layer: preset },
        { pluginId: 'rediscloud-zone-acl', item: 'db:full', layer: preset },
        { pluginId: 'webvm-terminal', item: 'csp:https://cxrtnc.leaningtech.com', layer: preset },
        { pluginId: 'webvm-terminal', item: "csp:'wasm-unsafe-eval'", layer: preset },
        { pluginId: 'webvm-terminal', item: 'csp:blob:', layer: preset },
        { pluginId: 'webvm-terminal', item: 'csp:data:', layer: preset },
        { pluginId: 'webvm-terminal', item: 'csp:wss://disks.webvm.io', layer: preset },
      ],
      chain: [
        {
          spec: '@hydrahost/preset-recommended',
          file: expect.stringMatching(/preset-recommended[\\/]preset\.json$/),
          version: '0.1.0',
        },
      ],
      layers: [
        {
          spec: '@hydrahost/preset-recommended',
          file: expect.stringMatching(/preset-recommended[\\/]preset\.json$/),
          version: '0.1.0',
        },
      ],
      databaseOnly: new Set(),
    });
  });
});
