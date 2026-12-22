// checkPluginsConfig against the installed plugins plus three plugins of a fixture operator root.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { installed } from './__test__/installed.js';
import { checkPluginsConfig } from './check.js';
import { type PluginLayerDocument, pluginLayerDocumentSchema } from './layer-document.js';

const GATED = '@fixture/plugin-gated';
const SOFT = '@fixture/plugin-soft';
const GHOST = '@fixture/plugin-ghost';
const HINT = 'The database layer causes this error. Set HYDRAOS_PLUGIN_DB_LAYER=off to start without it.';

function rootPlugin(name: string, id: string, key: Record<string, unknown>, manifest: string): Record<string, string> {
  return {
    [`node_modules/${name}/package.json`]: JSON.stringify({
      name,
      version: '1.0.0',
      main: 'index.js',
      hydraos: { id, backend: '.', ...key },
    }),
    [`node_modules/${name}/index.js`]: `const { z } = require('zod');\nmodule.exports = { id: '${id}', version: '1.0.0', ${manifest} };\n`,
  };
}

const ROOT_FILES = {
  'package.json': JSON.stringify({
    name: 'operator-root',
    private: true,
    dependencies: { [GATED]: '1.0.0', [SOFT]: '1.0.0', '@fixture/plugin-plain': '1.0.0' },
  }),
  ...rootPlugin('@fixture/plugin-plain', 'plain', {}, 'configSchema: z.object({})'),
  ...rootPlugin(
    GATED,
    'gated',
    { enable: 'when-configured' },
    "configSchema: z.object({ token: z.string().min(1) }), allowedGates: ['test.gate']",
  ),
  ...rootPlugin(
    SOFT,
    'soft',
    { enable: 'when-configured' },
    'configSchema: z.object({ token: z.string().min(1), region: z.string().optional() })',
  ),
};

let dir = '';
let env: NodeJS.ProcessEnv = {};

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'plugins-config-check-')));
  for (const [path, content] of Object.entries(ROOT_FILES)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  writeFileSync(join(dir, 'hydraos.config.json'), JSON.stringify({ management: 'config' }));
  writeFileSync(join(dir, 'snapshot.json'), 'not json');
  env = { HH_FORCE_BOSS: 'true', HYDRAOS_CONFIG: join(dir, 'hydraos.config.json'), HYDRAOS_PLUGIN_ROOT: dir };
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function layer(document: unknown): PluginLayerDocument {
  return pluginLayerDocumentSchema.parse(document);
}

describe('checkPluginsConfig', () => {
  it('passes for an empty layer', () => {
    const result = checkPluginsConfig({ layer: layer({}), env });

    expect(result).toMatchObject({ ok: true, errors: [] });
    expect(result.ok && result.status.configLayers.map((entry) => entry.kind)).toContain('database');
    expect(result.ok && result.status.databaseRevision).toBeUndefined();
    expect(result.ok && result.status.configLayers.map((entry) => entry.spec)).not.toContain(
      'HYDRAOS_PLUGIN_MANAGED_EDITION_ENABLED',
    );
  });

  it.skipIf(!installed('@hydrahost/managed-edition'))('labels the HH_FORCE_BOSS overlay with HH_FORCE_BOSS', () => {
    const result = checkPluginsConfig({ layer: layer({}), env });

    expect(result.ok && result.status.configLayers).toContainEqual({ kind: 'overlay', spec: 'HH_FORCE_BOSS' });
  });

  it('reports what the layer changes in the status of a passing result', () => {
    const result = checkPluginsConfig({
      layer: layer({ plugins: [{ package: '@fixture/plugin-plain', enabled: false }] }),
      env,
    });

    expect(result.ok && result.status.plugins.find((row) => row.id === 'plain')).toMatchObject({
      enabled: false,
      reason: 'layer-off',
      layer: 'database',
    });
  });

  it('fails when the layer binds a contract to a plugin that is not installed', () => {
    const result = checkPluginsConfig({ layer: layer({ bind: { 'hydraos/geocoder/v1': 'ghost' } }), env });

    expect(result.ok).toBe(false);
    expect(!result.ok && result.errors.join('\n')).toMatch(/hydraos\/geocoder\/v1.*ghost/s);
  });

  it('fails when the layer enables a plugin with a missing required setting that fails closed', () => {
    const result = checkPluginsConfig({
      layer: layer({ plugins: [{ package: GATED, settings: { token: '' } }] }),
      env,
    });

    expect(result).toEqual({
      ok: false,
      errors: [`Plugin "gated" config validation failed:\n  • token\n${HINT}`],
      warnings: expect.any(Array),
    });
  });

  it('fails when the layer enables a plugin whose gate no layer grants, one error per problem', () => {
    const plugins = [{ package: GATED, settings: { token: 'set' } }];
    const missing = checkPluginsConfig({ layer: layer({ plugins }), env });
    const granted = checkPluginsConfig({ layer: layer({ plugins, grants: { gated: ['gate:test.gate'] } }), env });

    expect(!missing.ok && missing.errors).toHaveLength(1);
    expect(!missing.ok && missing.errors[0]).toContain('Plugin "gated" declares gate:test.gate');
    expect(granted.ok).toBe(true);
  });

  it('returns warnings and still passes for a when-configured plugin with no settings', () => {
    const result = checkPluginsConfig({
      layer: layer({ plugins: [{ package: SOFT, settings: { region: 'eu' } }] }),
      env,
    });

    expect(result.ok).toBe(true);
    expect(result.warnings).toContain('plugin soft is not configured: token');
  });

  it('does not read HYDRAOS_PLUGIN_LAYER_SNAPSHOT', () => {
    const result = checkPluginsConfig({
      layer: layer({}),
      env: { ...env, HYDRAOS_PLUGIN_LAYER_SNAPSHOT: join(dir, 'snapshot.json') },
    });

    expect(result.ok).toBe(true);
  });

  it('skips a missing package that the layer disables, and reports it as a warning', () => {
    const result = checkPluginsConfig({ layer: layer({ plugins: [{ package: GHOST, enabled: false }] }), env });

    expect(result).toMatchObject({ ok: true, errors: [] });
    expect(result.warnings).toContain(
      `${GHOST} is listed in the database layer with enabled false but is not installed; the entry is skipped`,
    );
  });

  it.each([
    ['enabled true', { package: GHOST, enabled: true }],
    ['no enabled', { package: GHOST }],
  ])('fails for a missing package that the layer lists with %s', (_name, entry) => {
    const result = checkPluginsConfig({ layer: layer({ plugins: [entry] }), env });

    expect(result).toEqual({
      ok: false,
      errors: [
        expect.stringMatching(new RegExp(`^${GHOST} is listed in database but is not installed;.*${HINT}$`, 's')),
      ],
      warnings: [],
    });
  });

  it('names the revision that the caller gives in the hint', () => {
    const result = checkPluginsConfig({
      layer: layer({ plugins: [{ package: GATED, settings: { token: '' } }] }),
      env,
      revision: 7,
    });

    expect(!result.ok && result.errors).toEqual([
      expect.stringContaining(
        'Revision 7 of the database layer causes this error. Set HYDRAOS_PLUGIN_DB_LAYER=off to start without it.',
      ),
    ]);
  });

  it('keeps a missing package of a static layer fatal, and adds no hint to it', () => {
    const file = join(dir, 'static-ghost.config.json');
    writeFileSync(file, JSON.stringify({ management: 'config', plugins: [{ package: GHOST, enabled: false }] }));
    const result = checkPluginsConfig({
      layer: layer({ plugins: [{ package: GHOST, enabled: false }] }),
      env: { ...env, HYDRAOS_CONFIG: file },
    });

    expect(!result.ok && result.errors).toHaveLength(1);
    expect(!result.ok && result.errors[0]).toContain(`${GHOST} is listed in`);
    expect(!result.ok && result.errors[0]).not.toContain('HYDRAOS_PLUGIN_DB_LAYER');
  });

  it('fails when management is off, because the hub then ignores the layer', () => {
    const result = checkPluginsConfig({ layer: layer({}), env: { ...env, HYDRAOS_PLUGIN_MANAGEMENT: 'off' } });

    expect(result).toEqual({
      ok: false,
      errors: ['Plugin management is off, so the hub ignores the database layer'],
      warnings: [],
    });
  });

  it('returns a result and does not throw for a value of the env that the loader refuses', () => {
    const result = checkPluginsConfig({ layer: layer({}), env: { ...env, HYDRAOS_PLUGIN_MANAGEMENT: 'on' } });

    expect(result).toEqual({
      ok: false,
      errors: ['HYDRAOS_PLUGIN_MANAGEMENT must be off, config or full, got "on"'],
      warnings: [],
    });
  });
});
