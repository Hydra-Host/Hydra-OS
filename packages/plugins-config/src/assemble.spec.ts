import { envDefault, type HydraosPackageMeta, type PluginManifest } from '@hydrahost/plugin-sdk';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ZodTypeAny } from 'zod';

import { type AssembledRegistry, assemblePluginsConfig } from './assemble.js';
import type { DiscoveredPackage } from './discover.js';
import { type HydraosConfigEntry, labelEntry, type LoadedHydraosConfig, mergeLayer } from './hydraos-config.js';

declare module '@hydrahost/plugin-sdk' {
  interface HydraOsGateMap {
    'test.gate': { deviceId: string };
  }
}

const requireLikeThePlugins = createRequire(import.meta.url);
const { z }: typeof import('zod') = requireLikeThePlugins('zod');

afterEach(() => {
  vi.unstubAllEnvs();
});

function pkg(
  name: string,
  meta: Omit<HydraosPackageMeta, 'enable'> & { enable?: HydraosPackageMeta['enable'] },
  options: {
    configSchema?: ZodTypeAny;
    allowedGates?: PluginManifest['allowedGates'];
    schemaName?: string;
    operatorOnly?: boolean;
  } = {},
): DiscoveredPackage {
  return {
    name,
    meta: { enable: true, ...meta },
    version: '1.0.0',
    installedIn: 'plugins-config',
    usesRecords: false,
    manifest:
      meta.backend === undefined
        ? undefined
        : {
            id: meta.id,
            version: '1.0.0',
            ...(options.configSchema === undefined ? {} : { configSchema: options.configSchema }),
            ...(options.allowedGates === undefined ? {} : { allowedGates: options.allowedGates }),
            ...(options.schemaName === undefined ? {} : { schemaName: options.schemaName }),
            ...(options.operatorOnly === undefined ? {} : { operatorOnly: options.operatorOnly }),
          },
  };
}

const OPERATOR_FILE = '/etc/hydraos/hydraos.config.json';

type ConfigEntry = Parameters<typeof labelEntry>[0];

function layeredConfig(layers: readonly (readonly [string, readonly ConfigEntry[]])[]): LoadedHydraosConfig {
  const merged = new Map<string, HydraosConfigEntry>();
  for (const [label, entries] of layers) {
    mergeLayer(
      merged,
      entries.map((entry) => labelEntry(entry, label)),
    );
  }
  return {
    file: OPERATOR_FILE,
    management: 'off',
    plugins: [...merged.values()],
    bind: [],
    preferLists: [],
    grants: [],
    chain: [],
    layers: [],
    databaseOnly: new Set(),
  };
}

function operatorFile(plugins: ConfigEntry[] = []): LoadedHydraosConfig {
  return layeredConfig([[OPERATOR_FILE, plugins]]);
}

interface Assembled {
  registry: AssembledRegistry;
  warnings: string[];
  logs: string[];
}

function assemble(
  packages: DiscoveredPackage[],
  options: { config?: LoadedHydraosConfig; env?: NodeJS.ProcessEnv } = {},
): Assembled {
  const warnings: string[] = [];
  const logs: string[] = [];
  const registry = assemblePluginsConfig({
    packages,
    config: options.config ?? operatorFile(),
    env: options.env ?? {},
    logger: {
      warn(message) {
        warnings.push(message);
      },
      log(message) {
        logs.push(message);
      },
    },
  });
  return { registry, warnings, logs };
}

function enabledById(registry: AssembledRegistry): Record<string, boolean> {
  return Object.fromEntries(registry.entries.map((entry) => [entry.plugin.id, entry.enabled]));
}

const tokenSchema = z.object({ token: z.string() });

const gateSchema = z.object({
  url: z.string().url().default(envDefault('GATE_URL')),
  key: z.string().startsWith('sk_').default(envDefault('GATE_KEY')),
  webUrl: z
    .string()
    .default(envDefault('GATE_WEB_URL'))
    .transform((value) => value || undefined)
    .pipe(z.string().url().optional()),
});

function gatePackage(allowedGates?: PluginManifest['allowedGates']): DiscoveredPackage {
  return pkg(
    '@example/plugin-gate',
    { id: 'gate', backend: '.', enable: 'when-configured' },
    { configSchema: gateSchema, allowedGates },
  );
}

describe('assemblePluginsConfig', () => {
  it('applies the overlay over the file', () => {
    const { registry, warnings } = assemble([pkg('@example/plugin-foo', { id: 'foo', backend: '.' })], {
      config: operatorFile([
        { package: '@example/plugin-foo', enabled: true, settings: { region: 'us', limits: { max: 5 } } },
      ]),
      env: {
        HYDRAOS_PLUGIN_FOO_ENABLED: 'false',
        HYDRAOS_PLUGIN_FOO_SETTINGS: '{"limits":{"min":1}}',
        HYDRAOS_PLUGIN_GHOST_ENABLED: 'true',
      },
    });
    expect(registry.entries).toEqual([
      {
        plugin: { id: 'foo', version: '1.0.0' },
        enabled: false,
        settings: { region: 'us', limits: { max: 5, min: 1 } },
      },
    ]);
    expect(warnings).toEqual([
      'HYDRAOS_PLUGIN_GHOST_ENABLED names no installed plugin; ignored',
      `plugin foo has no settings schema and ignores settings from ${OPERATOR_FILE}, HYDRAOS_PLUGIN_FOO_SETTINGS`,
    ]);
  });

  it('exposes capabilities and a grants table on the registry', () => {
    const { registry, warnings } = assemble(
      [pkg('@example/plugin-foo', { id: 'foo', backend: '.' }, { allowedGates: ['test.gate'] })],
      { env: { HYDRAOS_PLUGIN_FOO_GRANTS: 'gate:test.gate' } },
    );

    expect(registry.capabilities.get('foo')?.gates).toEqual(['test.gate']);
    expect(registry.grants.problems).toEqual([]);
    expect(registry.status.grants).toEqual(registry.grants.rows);
    expect(registry.status.configLayers).toEqual([{ kind: 'overlay', spec: 'HYDRAOS_PLUGIN_FOO_GRANTS' }]);
    expect(warnings).toEqual([]);
  });

  it('records the overlay variable as the item source', () => {
    const { registry } = assemble(
      [pkg('@example/plugin-foo', { id: 'foo', backend: '.' }, { allowedGates: ['test.gate'] })],
      { env: { HYDRAOS_PLUGIN_FOO_GRANTS: 'gate:test.gate' } },
    );

    expect(registry.grants.rows).toEqual([
      {
        pluginId: 'foo',
        declared: ['gate:test.gate'],
        granted: ['gate:test.gate'],
        missing: [],
        sources: { 'gate:test.gate': 'HYDRAOS_PLUGIN_FOO_GRANTS' },
      },
    ]);
  });

  it('records a G1 problem and no capabilities for a disabled plugin', () => {
    const { registry } = assemble([
      pkg('@example/plugin-foo', { id: 'foo', backend: '.' }, { allowedGates: ['test.gate'] }),
      pkg('@example/plugin-bar', { id: 'bar', backend: '.', enable: false }, { allowedGates: ['test.gate'] }),
    ]);

    expect(registry.grants.problems.map((problem) => problem.code)).toEqual(['G1']);
    expect(registry.capabilities.get('foo')).toEqual({
      gates: [],
      csp: {},
      dataAccess: false,
      publicRoutes: [],
      staffCsp: {},
    });
    expect(registry.capabilities.has('bar')).toBe(false);
  });

  it('passes usesRecords to the grant resolver', () => {
    const { registry } = assemble([{ ...pkg('@example/plugin-foo', { id: 'foo', backend: '.' }), usesRecords: true }]);

    expect(registry.grants.problems.map((problem) => [problem.level, problem.code])).toEqual([['fail', 'G6']]);
  });

  it('records a G4 problem for a malformed env grant item, also under a key no plugin matches', () => {
    const { registry } = assemble(
      [pkg('@example/plugin-foo', { id: 'foo', backend: '.' }, { allowedGates: ['test.gate'] })],
      { env: { HYDRAOS_PLUGIN_FOO_GRANTS: 'gate:test.gate,full', HYDRAOS_PLUGIN_GHOST_GRANTS: 'full' } },
    );

    expect(registry.grants.problems.map((problem) => problem.code)).toEqual(['G4', 'G4']);
    expect(registry.capabilities.get('foo')?.gates).toEqual(['test.gate']);
  });

  it('skips settings validation for a disabled entry', () => {
    const { registry } = assemble(
      [pkg('@example/plugin-foo', { id: 'foo', backend: '.' }, { configSchema: tokenSchema })],
      { config: operatorFile([{ package: '@example/plugin-foo', enabled: false, settings: { token: 7 } }]) },
    );
    expect(registry.entries).toEqual([
      { plugin: expect.objectContaining({ id: 'foo' }), enabled: false, settings: { token: 7 } },
    ]);
  });

  it('fails boot naming the plugin and the field for an overlay-enabled entry with a bad setting', () => {
    expect(() =>
      assemble(
        [pkg('@example/plugin-foo', { id: 'foo', backend: '.', enable: false }, { configSchema: tokenSchema })],
        {
          config: operatorFile([{ package: '@example/plugin-foo', settings: { token: 7 } }]),
          env: { HYDRAOS_PLUGIN_FOO_ENABLED: 'true' },
        },
      ),
    ).toThrow(/^Plugin "foo" config validation failed:\n {2}• token$/);
  });

  it('enables a when-configured plugin when its schema parses', () => {
    vi.stubEnv('FOO_TOKEN', 'abc');
    const { registry, warnings } = assemble(
      [
        pkg(
          '@example/plugin-foo',
          { id: 'foo', backend: '.', enable: 'when-configured' },
          { configSchema: z.object({ token: z.string().min(1).default(envDefault('FOO_TOKEN')) }) },
        ),
      ],
      { env: { FOO_TOKEN: 'abc' } },
    );
    expect(enabledById(registry)).toEqual({ foo: true });
    expect(warnings).toEqual([]);
  });

  it('keeps a when-configured plugin disabled and silent when nothing is set', () => {
    const { registry, warnings, logs } = assemble([
      pkg(
        '@example/plugin-foo',
        { id: 'foo', backend: '.', enable: 'when-configured' },
        { configSchema: z.object({ token: z.string().min(1).default(envDefault('FOO_TOKEN')) }) },
      ),
    ]);
    expect(enabledById(registry)).toEqual({ foo: false });
    expect(warnings).toEqual([]);
    expect(logs).toEqual([]);
  });

  it('warns once naming the first failing field when a variable is set but invalid', () => {
    vi.stubEnv('FOO_URL', 'not-a-url');
    const { registry, warnings } = assemble(
      [
        pkg(
          '@example/plugin-foo',
          { id: 'foo', backend: '.', enable: 'when-configured' },
          {
            configSchema: z.object({
              url: z.string().url().default(envDefault('FOO_URL')),
              token: z.string().min(1).default(envDefault('FOO_TOKEN')),
            }),
          },
        ),
      ],
      { env: { FOO_URL: 'not-a-url' } },
    );
    expect(enabledById(registry)).toEqual({ foo: false });
    expect(warnings).toEqual(['plugin foo is not configured: url']);
  });

  it('does not warn for a variable that another candidate schema also reads', () => {
    vi.stubEnv('SHARED_ORG_ID', 'org-1');
    const schema = z.object({
      orgId: z.string().min(1).default(envDefault('SHARED_ORG_ID')),
      token: z.string().min(1),
    });
    const { registry, warnings } = assemble(
      [
        pkg('@example/plugin-foo', { id: 'foo', backend: '.', enable: 'when-configured' }, { configSchema: schema }),
        pkg('@example/plugin-bar', { id: 'bar', backend: '.', enable: 'when-configured' }, { configSchema: schema }),
      ],
      {
        config: operatorFile([{ package: '@example/plugin-bar', settings: { token: '' } }]),
        env: { SHARED_ORG_ID: 'org-1' },
      },
    );
    expect(enabledById(registry)).toEqual({ foo: false, bar: false });
    expect(warnings).toEqual(['plugin bar is not configured: token']);
  });

  it('does not count a fallback variable as configuring a plugin', () => {
    vi.stubEnv('FOO_BASE_URL', 'https://hub.example.com');
    const { registry, warnings } = assemble(
      [
        pkg(
          '@example/plugin-foo',
          { id: 'foo', backend: '.', enable: 'when-configured' },
          {
            configSchema: z.object({
              webUrl: z
                .string()
                .url()
                .default(envDefault(['FOO_WEB_URL', 'FOO_BASE_URL'])),
              token: z.string().min(1),
            }),
          },
        ),
      ],
      { env: { FOO_BASE_URL: 'https://hub.example.com' } },
    );
    expect(enabledById(registry)).toEqual({ foo: false });
    expect(warnings).toEqual([]);
  });

  it('fails boot when a gate plugin is set but invalid', () => {
    vi.stubEnv('GATE_URL', 'https://commerce.example.com');
    vi.stubEnv('GATE_KEY', 'pk_live');
    expect(() =>
      assemble([gatePackage(['test.gate'])], {
        env: { GATE_URL: 'https://commerce.example.com', GATE_KEY: 'pk_live' },
      }),
    ).toThrow(/^Plugin "gate" config validation failed:\n {2}• key$/);
  });

  it('keeps a gate plugin disabled and warning when a required field is missing', () => {
    vi.stubEnv('GATE_WEB_URL', '/');
    const { registry, warnings } = assemble([gatePackage(['test.gate'])], { env: { GATE_WEB_URL: '/' } });
    expect(enabledById(registry)).toEqual({ gate: false });
    expect(warnings).toEqual(['plugin gate is not configured: url']);
  });

  it('keeps warning instead of failing for a plugin without gates', () => {
    vi.stubEnv('GATE_URL', 'https://commerce.example.com');
    vi.stubEnv('GATE_KEY', 'pk_live');
    const { registry, warnings } = assemble([gatePackage()], {
      env: { GATE_URL: 'https://commerce.example.com', GATE_KEY: 'pk_live' },
    });
    expect(enabledById(registry)).toEqual({ gate: false });
    expect(warnings).toEqual(['plugin gate is not configured: key']);
  });

  it("fails boot when a gate plugin's file settings are invalid", () => {
    expect(() =>
      assemble([gatePackage(['test.gate'])], {
        config: operatorFile([{ package: '@example/plugin-gate', settings: { url: 'not-a-url', key: 'sk_live' } }]),
      }),
    ).toThrow(/^Plugin "gate" config validation failed:\n {2}• url$/);
  });

  const BASE_PRESET = '@hydrahost/managed-edition/preset';

  const regionPackage = (): DiscoveredPackage =>
    pkg(
      '@example/plugin-foo',
      { id: 'foo', backend: '.' },
      { configSchema: z.object({ region: z.string().default('us') }).refine(() => true) },
    );
  const typo: ConfigEntry = { package: '@example/plugin-foo', settings: { region: 'eu', regoin: 'sk_secret' } };

  it.each<[string, LoadedHydraosConfig, NodeJS.ProcessEnv, string]>([
    ['the base preset', layeredConfig([[BASE_PRESET, [typo]]]), {}, BASE_PRESET],
    ['the operator file', operatorFile([typo]), {}, OPERATOR_FILE],
    [
      'the overlay',
      operatorFile(),
      { HYDRAOS_PLUGIN_FOO_SETTINGS: JSON.stringify(typo.settings) },
      'HYDRAOS_PLUGIN_FOO_SETTINGS',
    ],
  ])('warns without the value about an unknown setting from %s and keeps booting', (_layer, config, env, layer) => {
    const { registry, warnings } = assemble([regionPackage()], { config, env });
    expect(registry.entries).toEqual([
      {
        plugin: expect.objectContaining({ id: 'foo' }),
        enabled: true,
        settings: { region: 'eu', regoin: 'sk_secret' },
      },
    ]);
    expect(warnings).toEqual([`plugin foo ignores unknown setting regoin from ${layer}`]);
  });

  it('warns once when settings reach a plugin with no settings schema', () => {
    const config = layeredConfig([
      [BASE_PRESET, [{ package: '@example/plugin-bare', settings: { a: 1 } }]],
      [OPERATOR_FILE, [{ package: '@example/plugin-bare', settings: { b: 2, c: 3 } }]],
    ]);
    const { registry, warnings } = assemble([pkg('@example/plugin-bare', { id: 'bare', backend: '.' })], { config });
    expect(enabledById(registry)).toEqual({ bare: true });
    expect(warnings).toEqual([
      `plugin bare has no settings schema and ignores settings from ${BASE_PRESET}, ${OPERATOR_FILE}`,
    ]);
  });

  it('skips the settings checks for a stub entry but not for another disabled plugin', () => {
    const stub: DiscoveredPackage = {
      ...pkg('@example/plugin-stub', { id: 'stub', backend: '.', enable: false }),
      stub: true,
    };
    const { registry, warnings } = assemble(
      [stub, pkg('@example/plugin-off', { id: 'off', backend: '.', enable: false })],
      {
        config: operatorFile([
          { package: '@example/plugin-stub', settings: { token: 'abc' } },
          { package: '@example/plugin-off', settings: { token: 'abc' } },
        ]),
      },
    );
    expect(enabledById(registry)).toEqual({ stub: false, off: false });
    expect(warnings).toEqual([`plugin off has no settings schema and ignores settings from ${OPERATOR_FILE}`]);
  });

  it('lets a file entry configure a built-in package', () => {
    const { registry, warnings } = assemble(
      [
        pkg(
          '@hydrahost/plugin-builtin',
          { id: 'builtin', backend: '.', enable: 'when-configured' },
          { configSchema: z.object({ token: z.string().min(1) }) },
        ),
      ],
      { config: operatorFile([{ package: '@hydrahost/plugin-builtin', settings: { token: 'abc' } }]) },
    );
    expect(registry.entries).toEqual([
      { plugin: expect.objectContaining({ id: 'builtin' }), enabled: true, settings: { token: 'abc' } },
    ]);
    expect(warnings).toEqual([]);
  });

  it('keeps candidate order', () => {
    const { registry } = assemble(
      [
        pkg('@example/plugin-c', { id: 'c', backend: '.' }),
        pkg('@example/bridge-plugin-d', { id: 'd', bridge: '.' }),
        pkg('@example/plugin-a', { id: 'a', backend: '.' }),
        pkg('@example/plugin-b', { id: 'b', backend: '.' }),
      ],
      {
        config: operatorFile([
          { package: '@example/plugin-b', settings: {} },
          { package: '@example/plugin-a', settings: {} },
        ]),
      },
    );
    expect(registry.entries.map((entry) => entry.plugin.id)).toEqual(['c', 'a', 'b']);
  });

  it('reports the id, version and operatorOnly of each enabled plugin with a frontend', () => {
    const frontend: HydraosPackageMeta['frontend'] = { kind: 'bundled', entry: './frontend-manifest' };
    const { registry } = assemble([
      pkg('@example/plugin-a', { id: 'a', backend: '.', frontend }),
      pkg('@example/plugin-b', { id: 'b', backend: '.', frontend, enable: false }),
      pkg('@example/plugin-c', { id: 'c', backend: '.' }),
      pkg('@example/plugin-d', { id: 'd', backend: '.', frontend }, { operatorOnly: true }),
    ]);
    expect(registry.enabledFrontendPlugins).toEqual([
      { id: 'a', version: '1.0.0', operatorOnly: false },
      { id: 'd', version: '1.0.0', operatorOnly: true },
    ]);
  });

  it('reports the frontend kind of each enabled plugin', () => {
    const frontend: HydraosPackageMeta['frontend'] = { kind: 'bundled', entry: './frontend-manifest' };
    const { registry } = assemble([
      pkg('@example/plugin-a', { id: 'a', backend: '.', frontend }),
      pkg('@example/plugin-b', { id: 'b', backend: '.', frontend, enable: false }),
      pkg('@example/plugin-c', { id: 'c', backend: '.' }),
    ]);
    expect([...registry.frontendKinds]).toEqual([['a', 'bundled']]);
  });

  it('fails when two enabled plugins replace one core slot', () => {
    const frontend: HydraosPackageMeta['frontend'] = {
      kind: 'bundled',
      entry: './frontend-manifest',
      slots: { replaces: ['dashboard-widget'] },
    };

    expect(() =>
      assemble([
        pkg('@example/plugin-a', { id: 'a', backend: '.', frontend }),
        pkg('@example/plugin-b', { id: 'b', backend: '.', frontend }),
      ]),
    ).toThrow(
      'plugins "a" and "b" both replace the slot "dashboard-widget"; disable one of them: HYDRAOS_PLUGIN_A_ENABLED=false or HYDRAOS_PLUGIN_B_ENABLED=false',
    );
  });

  it('boots with two replacers of one core slot when one of them is disabled', () => {
    const frontend: HydraosPackageMeta['frontend'] = {
      kind: 'bundled',
      entry: './frontend-manifest',
      slots: { replaces: ['dashboard-widget'] },
    };

    const { registry } = assemble([
      pkg('@example/plugin-a', { id: 'a', backend: '.', frontend }),
      pkg('@example/plugin-b', { id: 'b', backend: '.', frontend, enable: false }),
    ]);

    expect(registry.entries.map((entry) => [entry.plugin.id, entry.enabled])).toEqual([
      ['a', true],
      ['b', false],
    ]);
  });

  it('fails when two ids map to one overlay key', () => {
    expect(() =>
      assemble([
        pkg('@example/plugin-one', { id: 'foo-bar', backend: '.' }),
        pkg('@example/plugin-two', { id: 'foo_bar', backend: '.' }),
      ]),
    ).toThrow('plugin ids "foo-bar" and "foo_bar" both map to HYDRAOS_PLUGIN_FOO_BAR_*');
  });

  it('fails when two packages declare the same hydraos id', () => {
    expect(() =>
      assemble([
        pkg('@example/plugin-one', { id: 'foo', backend: '.' }),
        pkg('@example/plugin-two', { id: 'foo', backend: '.' }),
      ]),
    ).toThrow('plugin id "foo" is declared by both @example/plugin-one and @example/plugin-two');
  });

  it.each([true, false])('fails naming both schema names when enable %s meets a mismatched schemaName', (enable) => {
    expect(() =>
      assemble([
        pkg('@example/plugin-mail', { id: 'mail-relay', backend: '.', enable }, { schemaName: 'plugin_mail' }),
      ]),
    ).toThrow('Plugin "mail-relay" declares schemaName "plugin_mail", but its id requires "plugin_mail_relay"');
  });

  it('accepts a schemaName that matches the id and a manifest without one', () => {
    const { registry } = assemble([
      pkg('@example/plugin-mail', { id: 'mail-relay', backend: '.' }, { schemaName: 'plugin_mail_relay' }),
      pkg('@example/plugin-plain', { id: 'plain', backend: '.' }),
    ]);
    expect(enabledById(registry)).toEqual({ 'mail-relay': true, plain: true });
  });

  it('names the plugin when its settings default throws', () => {
    const configSchema = z.object({
      ranges: z.string().default(() => {
        throw new Error('zone a is listed twice\n    at parseRanges');
      }),
    });
    expect(() => assemble([pkg('@example/plugin-ufm', { id: 'ufm', backend: '.' }, { configSchema })])).toThrow(
      /^Plugin "ufm" config validation failed: zone a is listed twice$/,
    );
    const { registry, warnings } = assemble(
      [pkg('@example/plugin-ufm', { id: 'ufm', backend: '.', enable: 'when-configured' }, { configSchema })],
      { config: operatorFile([{ package: '@example/plugin-ufm', settings: { note: 'x' } }]) },
    );
    expect(enabledById(registry)).toEqual({ ufm: false });
    expect(warnings).toEqual([
      `plugin ufm ignores unknown setting note from ${OPERATOR_FILE}`,
      'plugin ufm is not configured: zone a is listed twice',
    ]);
  });
});
