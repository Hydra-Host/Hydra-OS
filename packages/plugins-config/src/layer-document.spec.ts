// The layer document schema, and how loadHydraosConfig merges one above the operator file.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PluginConfigLayerSchema, PluginLayerDocumentSchema, PluginStatusSchema } from '@repo/api-client/schemas';

import { type DatabaseLayerOption, loadHydraosConfig } from './hydraos-config.js';
import {
  DATABASE_LAYER_SPEC,
  EMPTY_LAYER_DOCUMENT,
  PLUGIN_MANAGEMENT_VALUES,
  type PluginLayerDocument,
  pluginLayerDocumentSchema,
  pluginLayerSnapshotSchema,
} from './layer-document.js';
import { PLUGIN_CONFIG_LAYER_KINDS } from './status.js';

const GEOCODER = 'hydraos/geocoder/v1';
const FOO = '@example/plugin-foo';

const DOCUMENT = {
  plugins: [{ package: FOO, enabled: true, settings: { level: 3 } }],
  bind: { [GEOCODER]: 'foo' },
  prefer: { 'hydraos/billing/v1': ['foo', 'bar'] },
  grants: { foo: ['gate:test.gate'] },
};

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function load(operatorFile: unknown, env: NodeJS.ProcessEnv, databaseLayer?: DatabaseLayerOption) {
  const root = mkdtempSync(join(tmpdir(), 'hydraos-layer-'));
  roots.push(root);
  writeFileSync(join(root, 'hydraos.config.json'), JSON.stringify(operatorFile));
  return {
    file: join(root, 'hydraos.config.json'),
    config: loadHydraosConfig({ cwd: root, env, requireFn: createRequire(join(root, 'index.js')), databaseLayer }),
  };
}

function parsed(document: unknown): PluginLayerDocument {
  return pluginLayerDocumentSchema.parse(document);
}

describe('pluginLayerDocumentSchema', () => {
  it('accepts plugins, bind, prefer and grants', () => {
    expect(pluginLayerDocumentSchema.parse(DOCUMENT)).toEqual(DOCUMENT);
    expect(pluginLayerDocumentSchema.parse({})).toEqual(EMPTY_LAYER_DOCUMENT);
  });

  it('rejects extends', () => {
    expect(pluginLayerDocumentSchema.safeParse({ ...DOCUMENT, extends: ['@example/preset'] }).success).toBe(false);
  });

  it('rejects management', () => {
    expect(pluginLayerDocumentSchema.safeParse({ ...DOCUMENT, management: 'full' }).success).toBe(false);
  });

  it('rejects $schema', () => {
    expect(pluginLayerDocumentSchema.safeParse({ ...DOCUMENT, $schema: './schema.json' }).success).toBe(false);
  });

  it('rejects a package listed twice', () => {
    const plugins = [
      { package: FOO, settings: {} },
      { package: FOO, settings: {} },
    ];
    const result = pluginLayerDocumentSchema.safeParse({ ...DOCUMENT, plugins });
    expect(result.error?.issues.map((issue) => issue.message)).toEqual([`package "${FOO}" is listed twice`]);
  });

  it('rejects a snapshot with no positive revision or with an unknown key', () => {
    expect(pluginLayerSnapshotSchema.safeParse({ revision: 0, layer: DOCUMENT }).success).toBe(false);
    expect(pluginLayerSnapshotSchema.safeParse({ revision: 1, layer: DOCUMENT, management: 'full' }).success).toBe(
      false,
    );
    expect(pluginLayerSnapshotSchema.parse({ revision: 4, layer: DOCUMENT })).toEqual({ revision: 4, layer: DOCUMENT });
  });

  it('lists the same layer kinds as the api-client schema', () => {
    const kinds = ['base-preset', 'preset', 'operator-file', 'database', 'overlay'];
    expect([...PLUGIN_CONFIG_LAYER_KINDS]).toEqual(kinds);
    expect(PluginConfigLayerSchema.shape.kind.options).toEqual(kinds);
  });

  it('parses to a document that the api-client schema accepts unchanged', () => {
    const keyed = { ...DOCUMENT, bind: { ...DOCUMENT.bind, 'hydraos/sdn-provider/v1': { INFINIBAND: 'foo' } } };
    expect(PluginLayerDocumentSchema.parse(parsed(keyed))).toEqual(keyed);
    expect(PluginLayerDocumentSchema.parse(parsed({ plugins: [{ package: FOO }] }))).toEqual({
      ...EMPTY_LAYER_DOCUMENT,
      plugins: [{ package: FOO, settings: {} }],
    });
  });

  it('lists the same management values as the api-client schema', () => {
    expect(PluginStatusSchema.shape.management.unwrap().options).toEqual([...PLUGIN_MANAGEMENT_VALUES]);
  });
});

describe('the management value of loadHydraosConfig', () => {
  it('is off with no layer and no variable', () => {
    expect(load({}, {}).config.management).toBe('off');
  });

  it('takes the operator file over a preset that it extends', () => {
    const root = mkdtempSync(join(tmpdir(), 'hydraos-layer-'));
    roots.push(root);
    writeFileSync(join(root, 'preset.json'), JSON.stringify({ management: 'full' }));
    writeFileSync(join(root, 'bare.json'), JSON.stringify({}));
    writeFileSync(join(root, 'hydraos.config.json'), JSON.stringify({ extends: ['./preset.json', './bare.json'] }));
    const requireFn = createRequire(join(root, 'index.js'));
    expect(loadHydraosConfig({ cwd: root, env: {}, requireFn }).management).toBe('full');

    writeFileSync(
      join(root, 'hydraos.config.json'),
      JSON.stringify({ extends: ['./preset.json'], management: 'config' }),
    );
    expect(loadHydraosConfig({ cwd: root, env: {}, requireFn }).management).toBe('config');
  });

  it('takes HYDRAOS_PLUGIN_MANAGEMENT over the operator file, and ignores a blank value', () => {
    expect(load({ management: 'full' }, { HYDRAOS_PLUGIN_MANAGEMENT: 'off' }).config.management).toBe('off');
    expect(load({ management: 'full' }, { HYDRAOS_PLUGIN_MANAGEMENT: ' ' }).config.management).toBe('full');
  });

  it('throws on a value of HYDRAOS_PLUGIN_MANAGEMENT that is not off, config or full', () => {
    expect(() => load({}, { HYDRAOS_PLUGIN_MANAGEMENT: 'on' })).toThrow(
      'HYDRAOS_PLUGIN_MANAGEMENT must be off, config or full, got "on"',
    );
  });
});

describe('the database layer of loadHydraosConfig', () => {
  const operatorFile = {
    management: 'config',
    plugins: [{ package: FOO, enabled: false, settings: { level: 1, region: 'eu' } }],
    bind: { [GEOCODER]: 'bar' },
    grants: { foo: ['gate:file.gate'] },
  };

  it('merges the layer above the operator file and labels its values', () => {
    const { file, config } = load(operatorFile, {}, parsed(DOCUMENT));

    expect(config.plugins).toEqual([
      {
        package: FOO,
        enabled: true,
        settings: { level: 3, region: 'eu' },
        sources: {
          package: DATABASE_LAYER_SPEC,
          enabled: DATABASE_LAYER_SPEC,
          settings: { level: DATABASE_LAYER_SPEC, region: file },
        },
      },
    ]);
    expect(config.bind).toEqual([{ contract: GEOCODER, plugin: 'foo', layer: DATABASE_LAYER_SPEC, basePreset: false }]);
    expect(config.preferLists).toEqual([
      { contract: 'hydraos/billing/v1', plugins: ['foo', 'bar'], layer: DATABASE_LAYER_SPEC },
    ]);
    expect(config.layers).toEqual([
      { spec: file, file, version: undefined },
      { spec: DATABASE_LAYER_SPEC, file: DATABASE_LAYER_SPEC, version: undefined },
    ]);
  });

  it('adds grants and keeps each grant of a lower layer', () => {
    const { file, config } = load(operatorFile, {}, parsed({ grants: { foo: ['gate:file.gate', 'gate:test.gate'] } }));

    expect(config.grants).toEqual([
      { pluginId: 'foo', item: 'gate:file.gate', layer: file },
      { pluginId: 'foo', item: 'gate:test.gate', layer: DATABASE_LAYER_SPEC },
    ]);
  });

  it('calls a thunk when management is on and merges what it returns', () => {
    const thunk = vi.fn(() => parsed(DOCUMENT));
    const { config } = load(operatorFile, {}, thunk);

    expect(thunk).toHaveBeenCalledOnce();
    expect(config.layers.at(-1)?.spec).toBe(DATABASE_LAYER_SPEC);
  });

  it('adds no layer when the thunk returns nothing', () => {
    const { file, config } = load(operatorFile, {}, () => undefined);

    expect(config.layers).toEqual([{ spec: file, file, version: undefined }]);
  });

  it('ignores the layer and never calls the thunk when management is off', () => {
    const thunk = vi.fn(() => parsed(DOCUMENT));
    const off = load({ ...operatorFile, management: 'off' }, {}, thunk);
    const unset = load({ plugins: operatorFile.plugins }, {}, parsed(DOCUMENT));
    const byEnv = load(operatorFile, { HYDRAOS_PLUGIN_MANAGEMENT: 'off' }, thunk);

    expect(thunk).not.toHaveBeenCalled();
    for (const { file, config } of [off, unset, byEnv]) {
      expect(config.layers).toEqual([{ spec: file, file, version: undefined }]);
      expect(config.plugins[0]?.enabled).toBe(false);
    }
  });
});
