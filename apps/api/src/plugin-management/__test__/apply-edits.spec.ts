// applyLayerEdits turns the applied layer document plus the stored edits into the candidate document.
import { EMPTY_LAYER_DOCUMENT, type PluginLayerDocument } from '@hydrahost/plugins-config';
import type { PluginLayerEdit } from '@repo/api-client';
import { describe, expect, it } from 'vitest';

import { applyLayerEdits } from '../apply-edits';

const HELLO = '@hydrahost/plugin-hello-world';
const GEOCODER = 'hydraos/geocoder/v1';
const FABRIC = 'hydraos/fabric/v1';

const BASE: PluginLayerDocument = {
  plugins: [{ package: HELLO, enabled: true, settings: { greeting: 'Hello' } }],
  bind: { [GEOCODER]: 'google-maps', [FABRIC]: { INFINIBAND: 'ufm' } },
  prefer: { [GEOCODER]: ['google-maps', 'osm'] },
  grants: { ufm: ['gate:device.provision', 'db:full'] },
};

describe('applyLayerEdits', () => {
  it('sets enabled on a package that the layer does not list yet', () => {
    const result = applyLayerEdits(EMPTY_LAYER_DOCUMENT, [{ kind: 'enabled', package: HELLO, value: false }]);

    expect(result.plugins).toEqual([{ package: HELLO, enabled: false, settings: {} }]);
  });

  it('removes enabled with a null value and drops an entry with no content', () => {
    const kept = applyLayerEdits(BASE, [{ kind: 'enabled', package: HELLO, value: null }]);
    const dropped = applyLayerEdits(BASE, [
      { kind: 'enabled', package: HELLO, value: null },
      { kind: 'setting', package: HELLO, key: 'greeting', remove: true },
    ]);

    expect(kept.plugins).toEqual([{ package: HELLO, settings: { greeting: 'Hello' } }]);
    expect(dropped.plugins).toEqual([]);
  });

  it('sets and removes a setting key', () => {
    const set = applyLayerEdits(BASE, [{ kind: 'setting', package: HELLO, key: 'limits', value: { max: 3 } }]);
    const removed = applyLayerEdits(set, [{ kind: 'setting', package: HELLO, key: 'greeting', remove: true }]);

    expect(set.plugins[0].settings).toEqual({ greeting: 'Hello', limits: { max: 3 } });
    expect(removed.plugins[0].settings).toEqual({ limits: { max: 3 } });
  });

  it('refuses a setting edit with no value and no remove, and takes a null value', () => {
    const set = applyLayerEdits(BASE, [{ kind: 'setting', package: HELLO, key: 'greeting', value: null }]);

    expect(() => applyLayerEdits(BASE, [{ kind: 'setting', package: HELLO, key: 'greeting' }])).toThrow();
    expect(() => applyLayerEdits(BASE, [{ kind: 'setting', package: HELLO, key: 'greeting', remove: false }])).toThrow();
    expect(set.plugins[0].settings).toEqual({ greeting: null });
  });

  it('replaces a plain bind and removes it', () => {
    const replaced = applyLayerEdits(BASE, [{ kind: 'bind', contract: GEOCODER, plugin: 'osm' }]);
    const removed = applyLayerEdits(BASE, [{ kind: 'bind', contract: GEOCODER, plugin: null }]);

    expect(replaced.bind[GEOCODER]).toBe('osm');
    expect(removed.bind).toEqual({ [FABRIC]: { INFINIBAND: 'ufm' } });
  });

  it('sets a keyed bind beside another key', () => {
    const added = applyLayerEdits(BASE, [{ kind: 'bind', contract: FABRIC, key: 'ETHERNET', plugin: 'netris' }]);
    const emptied = applyLayerEdits(BASE, [{ kind: 'bind', contract: FABRIC, key: 'INFINIBAND', plugin: null }]);

    expect(added.bind[FABRIC]).toEqual({ INFINIBAND: 'ufm', ETHERNET: 'netris' });
    expect(emptied.bind).toEqual({ [GEOCODER]: 'google-maps' });
  });

  it('refuses a keyed bind edit on a contract with a plain binding', () => {
    const before = structuredClone(BASE);

    expect(() => applyLayerEdits(BASE, [{ kind: 'bind', contract: GEOCODER, key: 'X', plugin: null }])).toThrow();
    expect(() => applyLayerEdits(BASE, [{ kind: 'bind', contract: GEOCODER, key: 'X', plugin: 'osm' }])).toThrow();
    expect(BASE.bind[GEOCODER]).toBe(before.bind[GEOCODER]);
  });

  it('creates a keyed binding on a contract with no binding and takes a keyed removal there', () => {
    const created = applyLayerEdits(EMPTY_LAYER_DOCUMENT, [{ kind: 'bind', contract: FABRIC, key: 'X', plugin: 'ufm' }]);
    const removed = applyLayerEdits(EMPTY_LAYER_DOCUMENT, [{ kind: 'bind', contract: FABRIC, key: 'X', plugin: null }]);

    expect(created.bind).toEqual({ [FABRIC]: { X: 'ufm' } });
    expect(removed.bind).toEqual({});
  });

  it('sets and removes a preference list', () => {
    const set = applyLayerEdits(BASE, [{ kind: 'prefer', contract: FABRIC, plugins: ['ufm', 'netris'] }]);
    const removed = applyLayerEdits(BASE, [{ kind: 'prefer', contract: GEOCODER, plugins: null }]);

    expect(set.prefer).toEqual({ [GEOCODER]: ['google-maps', 'osm'], [FABRIC]: ['ufm', 'netris'] });
    expect(removed.prefer).toEqual({});
  });

  it('adds a grant one time', () => {
    const edit: PluginLayerEdit = { kind: 'grant', pluginId: 'netris', item: 'gate:device.provision', granted: true };

    expect(applyLayerEdits(BASE, [edit, edit]).grants.netris).toEqual(['gate:device.provision']);
  });

  it('removes a grant and drops an empty plugin entry', () => {
    const one = applyLayerEdits(BASE, [{ kind: 'grant', pluginId: 'ufm', item: 'db:full', granted: false }]);
    const both = applyLayerEdits(one, [
      { kind: 'grant', pluginId: 'ufm', item: 'gate:device.provision', granted: false },
    ]);

    expect(one.grants).toEqual({ ufm: ['gate:device.provision'] });
    expect(both.grants).toEqual({});
  });

  it('replaces the whole document and applies later edits on top', () => {
    const result = applyLayerEdits(BASE, [
      { kind: 'replace', document: { plugins: [], bind: {}, prefer: {}, grants: { netris: ['db:full'] } } },
      { kind: 'enabled', package: HELLO, value: true },
    ]);

    expect(result).toEqual({
      plugins: [{ package: HELLO, enabled: true, settings: {} }],
      bind: {},
      prefer: {},
      grants: { netris: ['db:full'] },
    });
  });

  it('refuses a replace document that lists a package twice', () => {
    const entry = { package: HELLO, settings: { greeting: 'Hi' } };
    const document = { plugins: [entry, entry], bind: {}, prefer: {}, grants: {} };

    expect(() => applyLayerEdits(BASE, [{ kind: 'replace', document }])).toThrow('listed twice');
  });

  it('refuses a grant item and a plugin id of a bad form', () => {
    expect(() =>
      applyLayerEdits(BASE, [{ kind: 'grant', pluginId: 'ufm', item: 'everything', granted: true }]),
    ).toThrow();
    expect(() => applyLayerEdits(BASE, [{ kind: 'bind', contract: GEOCODER, plugin: 'Not An Id' }])).toThrow();
  });

  it('keeps the input document unchanged', () => {
    const before = structuredClone(BASE);

    applyLayerEdits(BASE, [
      { kind: 'setting', package: HELLO, key: 'greeting', value: 'Hi' },
      { kind: 'bind', contract: FABRIC, key: 'ETHERNET', plugin: 'netris' },
      { kind: 'prefer', contract: GEOCODER, plugins: ['osm'] },
      { kind: 'grant', pluginId: 'ufm', item: 'db:full', granted: false },
    ]);

    expect(BASE).toEqual(before);
  });
});
