// The list of changes between two database layer documents.
import { describe, expect, it } from 'vitest';

import { PluginLayerChangeAreaSchema } from '@repo/api-client/schemas';

import { diffLayerDocuments, LAYER_CHANGE_AREAS } from './layer-diff.js';
import { type PluginLayerDocument, pluginLayerDocumentSchema } from './layer-document.js';

const FOO = '@example/plugin-foo';
const BAR = '@example/plugin-bar';
const GEOCODER = 'hydraos/geocoder/v1';
const SDN = 'hydraos/sdn-provider/v1';

function layer(document: unknown): PluginLayerDocument {
  return pluginLayerDocumentSchema.parse(document);
}

const BASE = layer({
  plugins: [{ package: FOO, enabled: true, settings: { region: 'eu', limits: { burst: 2, rate: 5 } } }],
  bind: { [GEOCODER]: 'foo', [SDN]: { INFINIBAND: 'ufm' } },
  prefer: { 'hydraos/billing/v1': ['foo', 'bar'] },
  grants: { foo: ['gate:a.gate'] },
});

describe('diffLayerDocuments', () => {
  it('reports nothing for equal documents', () => {
    const reordered = layer({
      ...BASE,
      plugins: [{ package: FOO, enabled: true, settings: { limits: { rate: 5, burst: 2 }, region: 'eu' } }],
    });

    expect(diffLayerDocuments(BASE, BASE)).toEqual([]);
    expect(diffLayerDocuments(BASE, reordered)).toEqual([]);
  });

  it('reports an enabled change', () => {
    const plugins = [{ ...BASE.plugins[0], enabled: false }];

    expect(diffLayerDocuments(BASE, layer({ ...BASE, plugins }))).toEqual([
      { area: 'enabled', subject: FOO, before: true, after: false },
    ]);
  });

  it('reports an enabled value that the layer drops', () => {
    const plugins = [{ package: FOO, settings: BASE.plugins[0]?.settings }];

    expect(diffLayerDocuments(BASE, layer({ ...BASE, plugins }))).toEqual([
      { area: 'enabled', subject: FOO, before: true },
    ]);
  });

  it('reports a setting change per top-level key', () => {
    const settings = { region: 'us', limits: { burst: 2, rate: 9 }, zone: 'a' };
    const plugins = [{ ...BASE.plugins[0], settings }];

    expect(diffLayerDocuments(BASE, layer({ ...BASE, plugins }))).toEqual([
      { area: 'setting', subject: FOO, key: 'limits', before: { burst: 2, rate: 5 }, after: { burst: 2, rate: 9 } },
      { area: 'setting', subject: FOO, key: 'region', before: 'eu', after: 'us' },
      { area: 'setting', subject: FOO, key: 'zone', after: 'a' },
    ]);
  });

  it('reports a removed setting key', () => {
    const plugins = [{ ...BASE.plugins[0], settings: { limits: { burst: 2, rate: 5 } } }];

    expect(diffLayerDocuments(BASE, layer({ ...BASE, plugins }))).toEqual([
      { area: 'setting', subject: FOO, key: 'region', before: 'eu' },
    ]);
  });

  it('reports a bind change with the contract as subject', () => {
    const bind = { [GEOCODER]: 'bar', [SDN]: { INFINIBAND: 'ufm', ETHERNET: 'netris' } };

    expect(diffLayerDocuments(BASE, layer({ ...BASE, bind }))).toEqual([
      { area: 'bind', subject: GEOCODER, before: 'foo', after: 'bar' },
      { area: 'bind', subject: SDN, key: 'ETHERNET', after: 'netris' },
    ]);
  });

  it('reports a plain bind that replaces a keyed one as a removal and an addition', () => {
    const bind = { [GEOCODER]: 'foo', [SDN]: 'netris' };

    expect(diffLayerDocuments(BASE, layer({ ...BASE, bind }))).toEqual([
      { area: 'bind', subject: SDN, after: 'netris' },
      { area: 'bind', subject: SDN, key: 'INFINIBAND', before: 'ufm' },
    ]);
  });

  it('reports a prefer list whose order changes', () => {
    const prefer = { 'hydraos/billing/v1': ['bar', 'foo'] };

    expect(diffLayerDocuments(BASE, layer({ ...BASE, prefer }))).toEqual([
      { area: 'prefer', subject: 'hydraos/billing/v1', before: ['foo', 'bar'], after: ['bar', 'foo'] },
    ]);
  });

  it('reports an added and a removed grant as two changes', () => {
    const grants = { foo: ['gate:b.gate'] };

    expect(diffLayerDocuments(BASE, layer({ ...BASE, grants }))).toEqual([
      { area: 'grant', subject: 'foo', key: 'gate:a.gate', before: true },
      { area: 'grant', subject: 'foo', key: 'gate:b.gate', after: true },
    ]);
  });

  it('reports a new package with an enabled value as one change', () => {
    const plugins = [...BASE.plugins, { package: BAR, enabled: true }];

    expect(diffLayerDocuments(BASE, layer({ ...BASE, plugins }))).toEqual([
      { area: 'enabled', subject: BAR, after: true },
    ]);
  });

  it('reports a new package with a setting as one change', () => {
    const plugins = [...BASE.plugins, { package: BAR, settings: { region: 'us' } }];

    expect(diffLayerDocuments(BASE, layer({ ...BASE, plugins }))).toEqual([
      { area: 'setting', subject: BAR, key: 'region', after: 'us' },
    ]);
  });

  it('reports a new package entry with no values as one package change', () => {
    const plugins = [...BASE.plugins, { package: BAR }];

    expect(diffLayerDocuments(BASE, layer({ ...BASE, plugins }))).toEqual([
      { area: 'package', subject: BAR, after: true },
    ]);
  });

  it('reports the removal of an entry that held values as the value removals only', () => {
    const plugins = [...BASE.plugins, { package: BAR, enabled: false, settings: { region: 'us' } }];

    expect(diffLayerDocuments(layer({ ...BASE, plugins }), BASE)).toEqual([
      { area: 'enabled', subject: BAR, before: false },
      { area: 'setting', subject: BAR, key: 'region', before: 'us' },
    ]);
  });

  it('reports the removal of a bare entry as one package change', () => {
    const plugins = [...BASE.plugins, { package: BAR }];

    expect(diffLayerDocuments(layer({ ...BASE, plugins }), BASE)).toEqual([
      { area: 'package', subject: BAR, before: true },
    ]);
  });

  it('reports no package change for an entry that stays and loses its last value', () => {
    const from = layer({ ...BASE, plugins: [...BASE.plugins, { package: BAR, enabled: true }] });
    const to = layer({ ...BASE, plugins: [...BASE.plugins, { package: BAR }] });

    expect(diffLayerDocuments(from, to)).toEqual([{ area: 'enabled', subject: BAR, before: true }]);
  });

  it('lists the same change areas as the api-client schema', () => {
    expect(PluginLayerChangeAreaSchema.options).toEqual([...LAYER_CHANGE_AREAS]);
  });
});
