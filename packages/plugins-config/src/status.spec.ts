// Proves the operator status rows, setting sources and config layers that assembly builds, and that no setting value or zod message leaks.
import { envDefault, envParsed, type HydraosPackageMeta } from '@hydrahost/plugin-sdk';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ZodTypeAny } from 'zod';

import { assemblePluginsConfig } from './assemble.js';
import type { DiscoveredPackage, InstalledIn } from './discover.js';
import { type HydraosConfigEntry, labelEntry, type LoadedHydraosConfig, mergeLayer } from './hydraos-config.js';

const requireHere = createRequire(import.meta.url);
const { z }: typeof import('zod') = requireHere('zod');
const HUB_SDK = z.object({ version: z.string() }).parse(requireHere('@hydrahost/plugin-sdk/package.json')).version;

const OPERATOR_FILE = '/etc/hydraos/hydraos.config.json';
const BASE_PRESET = '@example/base-preset';
const FORCE_BOSS_LABELS = new Map([['HYDRAOS_PLUGIN_MANAGED_EDITION_ENABLED', 'HH_FORCE_BOSS']]);

afterEach(() => {
  vi.unstubAllEnvs();
});

function pkg(
  name: string,
  meta: Omit<HydraosPackageMeta, 'enable'> & { enable?: HydraosPackageMeta['enable'] },
  options: { configSchema?: ZodTypeAny; version?: string; installedIn?: InstalledIn; stub?: true } = {},
): DiscoveredPackage {
  const version = options.version ?? '1.0.0';
  return {
    name,
    meta: { enable: true, ...meta },
    version,
    installedIn: options.installedIn ?? 'plugins-config',
    usesRecords: false,
    manifest:
      meta.backend === undefined
        ? undefined
        : {
            id: meta.id,
            version,
            ...(options.configSchema === undefined ? {} : { configSchema: options.configSchema }),
          },
    ...(options.stub === undefined ? {} : { stub: options.stub }),
  };
}

type ConfigEntry = Parameters<typeof labelEntry>[0];

function operatorConfig(entries: readonly ConfigEntry[] = []): LoadedHydraosConfig {
  const merged = new Map<string, HydraosConfigEntry>();
  mergeLayer(
    merged,
    entries.map((entry) => labelEntry(entry, OPERATOR_FILE)),
  );
  return {
    file: OPERATOR_FILE,
    management: 'off',
    plugins: [...merged.values()],
    bind: [],
    preferLists: [],
    grants: [],
    chain: [],
    layers: [
      { spec: BASE_PRESET, file: '/opt/node_modules/@example/base-preset/preset.json', version: '3.0.0' },
      { spec: OPERATOR_FILE, file: OPERATOR_FILE, version: undefined },
    ],
    databaseOnly: new Set(),
  };
}

function assemble(
  packages: DiscoveredPackage[],
  options: {
    config?: LoadedHydraosConfig;
    env?: Record<string, string>;
    overlayLabels?: ReadonlyMap<string, string>;
  } = {},
) {
  const env = options.env ?? {};
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  const warnings: string[] = [];
  const registry = assemblePluginsConfig({
    packages,
    config: options.config ?? operatorConfig(),
    env,
    logger: {
      warn(message) {
        warnings.push(message);
      },
    },
    ...(options.overlayLabels === undefined ? {} : { overlayLabels: options.overlayLabels }),
  });
  return { status: registry.status, warnings };
}

describe('plugin status', () => {
  it('gives each discovered package one row with the reason for its enabled state, in plugin-id order', () => {
    const tokenSchema = z.object({ token: z.string().min(1).default(envDefault('C_TOKEN')) });
    const secretSchema = z.object({
      secretKey: z.string().min(1).default(envDefault('D_SECRET_KEY')),
      region: z.string().default('us'),
    });
    const { status } = assemble(
      [
        pkg('@example/plugin-p', { id: 'p', backend: '.' }),
        pkg('@example/bridge-i', { id: 'i', bridge: '.' }),
        pkg('@example/plugin-h', { id: 'h', backend: '.', enable: false }, { stub: true }),
        pkg('@example/plugin-f', { id: 'f', backend: '.' }),
        pkg('@example/plugin-e', { id: 'e', backend: '.', enable: false }),
        pkg('@example/plugin-d', { id: 'd', backend: '.', enable: 'when-configured' }, { configSchema: secretSchema }),
        pkg('@example/plugin-c', { id: 'c', backend: '.', enable: 'when-configured' }, { configSchema: tokenSchema }),
        pkg('@example/plugin-b', { id: 'b', backend: '.', enable: false }),
        pkg('@example/plugin-a', { id: 'a', backend: '.' }),
      ],
      {
        config: operatorConfig([{ package: '@example/plugin-e', enabled: true, settings: {} }]),
        env: { C_TOKEN: 'abc', HYDRAOS_PLUGIN_F_ENABLED: 'false' },
      },
    );
    const reasons = Object.fromEntries(
      status.plugins.map((row) => [
        row.id,
        {
          enabled: row.enabled,
          reason: row.reason,
          layer: row.layer,
          missingSettings: row.missingSettings,
        },
      ]),
    );
    expect(reasons).toEqual({
      a: { enabled: true, reason: 'default-on' },
      b: { enabled: false, reason: 'default-off' },
      c: { enabled: true, reason: 'configured' },
      d: { enabled: false, reason: 'not-configured', missingSettings: ['secretKey'] },
      e: { enabled: true, reason: 'layer-on', layer: OPERATOR_FILE },
      f: { enabled: false, reason: 'layer-off', layer: 'HYDRAOS_PLUGIN_F_ENABLED' },
      h: { enabled: false, reason: 'load-failed' },
      i: { enabled: false, reason: 'no-hub-backend' },
      p: { enabled: true, reason: 'default-on' },
    });
    expect(status.plugins.map((row) => row.id)).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'h', 'i', 'p']);
  });

  it('names the source of each setting key and never a setting value', () => {
    const schema = z.object({
      token: z.string().min(1).default(envDefault('M_TOKEN')),
      apiKey: z
        .string()
        .min(1)
        .default(envDefault(['M_API_KEY', 'M_KEY'])),
      region: z.string().default('us'),
    });
    const { status, warnings } = assemble(
      [pkg('@example/plugin-m', { id: 'm', backend: '.', enable: 'when-configured' }, { configSchema: schema })],
      {
        config: operatorConfig([
          { package: '@example/plugin-m', settings: { token: 'file-secret-token', extra: 'unused' } },
        ]),
        env: { M_KEY: 'env-secret-key' },
      },
    );
    expect(status.plugins).toEqual([
      {
        id: 'm',
        package: '@example/plugin-m',
        version: '1.0.0',
        installedIn: 'hub',
        enabled: true,
        reason: 'configured',
        settingSources: { token: OPERATOR_FILE, extra: OPERATOR_FILE, apiKey: 'env:M_KEY' },
        ignoredSettings: ['extra'],
        spokeParts: { zoneController: false, agent: false },
      },
    ]);
    expect(warnings).toEqual([`plugin m ignores unknown setting extra from ${OPERATOR_FILE}`]);
    expect(JSON.stringify(status)).not.toContain('file-secret-token');
    expect(JSON.stringify(status)).not.toContain('env-secret-key');
  });

  it('states which parts of a plugin run outside the hub, also for a plugin that the hub leaves off', () => {
    const { status } = assemble(
      [
        pkg('@example/plugin-plain', { id: 'plain', backend: '.' }),
        pkg('@example/plugin-spoke', { id: 'spoke', backend: '.', bridge: '.', agent: './agent' }),
        pkg('@example/plugin-agent', { id: 'device', agent: './agent', enable: false }),
        pkg('@example/plugin-zone', { id: 'zone', bridge: '.', enable: false }),
      ],
      {},
    );
    const parts = Object.fromEntries(status.plugins.map((row) => [row.id, row.spokeParts]));

    expect(parts).toEqual({
      plain: { zoneController: false, agent: false },
      spoke: { zoneController: true, agent: true },
      device: { zoneController: false, agent: true },
      zone: { zoneController: true, agent: false },
    });
  });

  it('names the variable whose value the setting parses, not the first one set', () => {
    const schema = z.object({
      systemTickets: z
        .boolean()
        .default(envParsed(['M_FLAG', 'M_FLAG_ALT'], (raw) => (raw === 'on' ? true : undefined), false)),
      mode: z.boolean().default(envParsed('M_MODE', (raw) => (raw === 'prod' ? true : undefined), false)),
    });
    const { status } = assemble([pkg('@example/plugin-m', { id: 'm', backend: '.' }, { configSchema: schema })], {
      env: { M_FLAG: 'off', M_FLAG_ALT: 'on', M_MODE: 'dev' },
    });
    expect(status.plugins[0]?.settingSources).toEqual({ systemTickets: 'env:M_FLAG_ALT' });
  });

  it('lists the config layers in merge order, with the overlay variables last', () => {
    const { status } = assemble([pkg('@example/plugin-a', { id: 'a', backend: '.' })], {
      env: {
        HYDRAOS_BASE_PRESET: BASE_PRESET,
        HYDRAOS_PLUGIN_A_SETTINGS: '{}',
        HYDRAOS_PLUGIN_A_ENABLED: 'true',
        HYDRAOS_PLUGIN_GHOST_ENABLED: 'true',
      },
    });
    expect(status.sdkVersion).toBe(HUB_SDK);
    expect(status.configLayers).toEqual([
      { kind: 'base-preset', spec: BASE_PRESET, version: '3.0.0' },
      { kind: 'operator-file', spec: OPERATOR_FILE },
      { kind: 'overlay', spec: 'HYDRAOS_PLUGIN_A_ENABLED' },
      { kind: 'overlay', spec: 'HYDRAOS_PLUGIN_A_SETTINGS' },
    ]);
  });

  it('reports a preset layer between the base preset and the operator file', () => {
    const config = operatorConfig();
    const { status } = assemble([pkg('@example/plugin-a', { id: 'a', backend: '.' })], {
      config: {
        ...config,
        layers: [
          config.layers[0]!,
          { spec: './presets/team.json', file: '/etc/hydraos/presets/team.json', version: undefined },
          config.layers[1]!,
        ],
      },
      env: { HYDRAOS_BASE_PRESET: BASE_PRESET },
    });
    expect(status.configLayers).toEqual([
      { kind: 'base-preset', spec: BASE_PRESET, version: '3.0.0' },
      { kind: 'preset', spec: './presets/team.json' },
      { kind: 'operator-file', spec: OPERATOR_FILE },
    ]);
  });

  it('reports the database layer above the operator file, and a preset with the name database as a preset', () => {
    const config = operatorConfig();
    const { status } = assemble([pkg('@example/plugin-a', { id: 'a', backend: '.' })], {
      config: {
        ...config,
        management: 'config',
        layers: [
          { spec: 'database', file: '/opt/node_modules/database/preset.json', version: '1.0.0' },
          config.layers[1]!,
          { spec: 'database', file: 'database', version: undefined },
        ],
      },
    });
    expect(status.configLayers).toEqual([
      { kind: 'preset', spec: 'database', version: '1.0.0' },
      { kind: 'operator-file', spec: OPERATOR_FILE },
      { kind: 'database', spec: 'database' },
    ]);
    expect(status.management).toBe('config');
    expect(status.databaseRevision).toBeUndefined();
  });

  it('lists no missing setting for a root-level issue or for a default that throws', () => {
    const rootSchema = z
      .object({ region: z.string().default('us') })
      .superRefine((_value, ctx) => ctx.addIssue({ code: 'custom', message: 'needs a region pair' }));
    const throwingSchema = z.object({
      limit: z.number().default(
        envParsed(
          'T_LIMIT',
          (): number => {
            throw new Error('T_LIMIT is not a number');
          },
          1,
        ),
      ),
    });
    const { status } = assemble(
      [
        pkg('@example/plugin-r', { id: 'r', backend: '.', enable: 'when-configured' }, { configSchema: rootSchema }),
        pkg(
          '@example/plugin-t',
          { id: 't', backend: '.', enable: 'when-configured' },
          { configSchema: throwingSchema },
        ),
      ],
      { env: { T_LIMIT: 'many' } },
    );
    expect(status.plugins.map(({ id, reason, missingSettings }) => ({ id, reason, missingSettings }))).toEqual([
      { id: 'r', reason: 'not-configured', missingSettings: [] },
      { id: 't', reason: 'not-configured', missingSettings: [] },
    ]);
  });

  it('labels an HH_FORCE_BOSS disable with HH_FORCE_BOSS', () => {
    const { status } = assemble([pkg('@hydrahost/managed-edition', { id: 'managed-edition', backend: '.' })], {
      env: { HYDRAOS_PLUGIN_MANAGED_EDITION_ENABLED: 'false' },
      overlayLabels: FORCE_BOSS_LABELS,
    });
    expect(status.plugins).toEqual([
      expect.objectContaining({ id: 'managed-edition', enabled: false, reason: 'layer-off', layer: 'HH_FORCE_BOSS' }),
    ]);
    expect(status.configLayers.at(-1)).toEqual({ kind: 'overlay', spec: 'HH_FORCE_BOSS' });
  });

  it('reports the package version and where the hub found the package', () => {
    const { status } = assemble([
      pkg('@acme/plugin-x', { id: 'x', backend: '.' }, { version: '2.1.0', installedIn: 'operator-root' }),
      pkg('@example/bridge-y', { id: 'y', bridge: '.' }, { version: '0.3.0' }),
    ]);
    expect(
      status.plugins.map(({ id, package: name, version, installedIn }) => ({ id, name, version, installedIn })),
    ).toEqual([
      { id: 'x', name: '@acme/plugin-x', version: '2.1.0', installedIn: 'operator-root' },
      { id: 'y', name: '@example/bridge-y', version: '0.3.0', installedIn: 'hub' },
    ]);
  });

  it('warns with the failing key path and not the zod message, which quotes the value', () => {
    const schema = z.object({
      mode: z
        .string()
        .default(envDefault('N_MODE'))
        .pipe(z.enum(['fast', 'safe'])),
    });
    const { warnings } = assemble(
      [pkg('@example/plugin-n', { id: 'n', backend: '.', enable: 'when-configured' }, { configSchema: schema })],
      { env: { N_MODE: 'secret-value' } },
    );
    expect(warnings).toEqual(['plugin n is not configured: mode']);
  });

  it('fails boot with the failing key path and not the zod message', () => {
    expect(() =>
      assemble(
        [
          pkg(
            '@example/plugin-q',
            { id: 'q', backend: '.' },
            { configSchema: z.object({ mode: z.enum(['fast', 'safe']) }) },
          ),
        ],
        { config: operatorConfig([{ package: '@example/plugin-q', settings: { mode: 'secret-value' } }]) },
      ),
    ).toThrow(/^Plugin "q" config validation failed:\n {2}• mode$/);
  });
});
