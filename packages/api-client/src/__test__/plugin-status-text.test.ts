// Pins the binding, grant and unbound-candidate text that the CLI doctor and the web plugin page share.
import { describe, expect, it } from 'vitest';

import {
  bindingBound,
  bindingWhy,
  grantRowsWithItems,
  grantSources,
  isBindingBound,
  layerChain,
  pluginSettingSources,
  unboundCandidates,
} from '../plugin-status-text';
import type { PluginConfigLayer, PluginContractBinding, PluginGrantRow } from '../schemas/plugins';

const OPERATOR_FILE = '/etc/hydraos/hydraos.config.json';
const LAYERS: PluginConfigLayer[] = [
  { kind: 'base-preset', spec: '@hydrahost/preset-recommended', version: '1.0.0' },
  { kind: 'operator-file', spec: OPERATOR_FILE },
];

function binding(fields: Partial<PluginContractBinding>): PluginContractBinding {
  return {
    contract: 'hydraos/geocoder/v1',
    cardinality: 'one',
    runsOn: 'hub',
    provider: null,
    candidates: [],
    reason: 'no-candidate',
    definedBy: 'hydraos',
    slots: [],
    ...fields,
  };
}

function grant(fields: Partial<PluginGrantRow>): PluginGrantRow {
  return { pluginId: 'p', declared: [], granted: [], missing: [], sources: {}, ...fields };
}

describe('layerChain', () => {
  it('joins the layers in merge order with the preset version', () => {
    expect(layerChain(LAYERS)).toBe(`@hydrahost/preset-recommended@1.0.0 → ${OPERATOR_FILE}`);
  });

  it('names an empty chain', () => {
    expect(layerChain([])).toBe('(none)');
  });
});

describe('pluginSettingSources', () => {
  it('names the operator file by its kind and keeps other labels', () => {
    const sources = pluginSettingSources(
      {
        id: 'p',
        package: '@example/plugin-p',
        version: '1.0.0',
        installedIn: 'hub',
        enabled: true,
        reason: 'configured',
        settingSources: { token: 'env:P_TOKEN', region: OPERATOR_FILE },
        ignoredSettings: [],
        spokeParts: { zoneController: false, agent: false },
      },
      LAYERS,
    );

    expect(sources).toEqual([
      { key: 'token', source: 'env:P_TOKEN' },
      { key: 'region', source: 'operator file' },
    ]);
  });
});

describe('bindingBound and bindingWhy', () => {
  it.each<[string, PluginContractBinding, string, string]>([
    [
      'an operator bind',
      binding({ provider: 'mapbox', candidates: ['mapbox', 'opencage'], reason: 'bind', layer: OPERATOR_FILE }),
      'mapbox',
      'bind (operator file)',
    ],
    [
      'a keyed binding',
      binding({ cardinality: 'one-per-key', key: 'APC', provider: 'apc-pdu', reason: 'only-candidate' }),
      'APC → apc-pdu',
      'only candidate',
    ],
    ['an owner fallback', binding({ reason: 'owner-fallback', fallback: 'core-smtp' }), 'core-smtp', 'owner fallback'],
    [
      'a many contract',
      binding({ cardinality: 'many', candidates: ['arista', 'netris'], reason: 'every-candidate' }),
      'arista, netris',
      'each record picks',
    ],
    ['no candidate', binding({}), '(none)', 'no candidate'],
    ['a reason from a newer hub', binding({ reason: 'future-reason' }), '(none)', 'future-reason'],
    ['an owner fallback with no fallback', binding({ reason: 'owner-fallback' }), '(none)', 'owner fallback'],
    [
      'a many contract with no candidate',
      binding({ cardinality: 'many', reason: 'every-candidate' }),
      '(none)',
      'no candidate',
    ],
    ['a key with no provider', binding({ cardinality: 'one-per-key', key: 'APC' }), 'APC → (none)', 'no candidate'],
  ])('prints %s', (_label, row, bound, why) => {
    expect(bindingBound(row)).toBe(bound);
    expect(bindingWhy(row, LAYERS)).toBe(why);
  });
});

describe('isBindingBound', () => {
  it.each<[string, PluginContractBinding, boolean]>([
    ['a provider', binding({ provider: 'mapbox', reason: 'bind' }), true],
    ['an owner fallback', binding({ reason: 'owner-fallback', fallback: 'core-smtp' }), true],
    ['an owner fallback with no fallback', binding({ reason: 'owner-fallback' }), false],
    [
      'a many contract with candidates',
      binding({ cardinality: 'many', candidates: ['arista'], reason: 'every-candidate' }),
      true,
    ],
    ['a many contract with no candidate', binding({ cardinality: 'many', reason: 'every-candidate' }), false],
    ['no candidate', binding({}), false],
    ['a key with no provider', binding({ cardinality: 'one-per-key', key: 'APC' }), false],
    ['a reason from a newer hub', binding({ reason: 'future-reason' }), false],
  ])('reads %s as bound: %s', (_label, row, bound) => {
    expect(isBindingBound(row)).toBe(bound);
  });
});

describe('unboundCandidates', () => {
  it('lists each candidate of a one contract that another plugin holds', () => {
    const rows = unboundCandidates([
      binding({ provider: 'mapbox', candidates: ['mapbox', 'opencage'], reason: 'bind' }),
      binding({ cardinality: 'many', candidates: ['arista', 'netris'], reason: 'every-candidate' }),
      binding({ contract: 'hydraos/billing/v1' }),
    ]);

    expect(rows).toEqual([{ candidate: 'opencage', contract: 'hydraos/geocoder/v1', holder: 'mapbox' }]);
  });
});

describe('grant rows', () => {
  it('keeps only the rows that declare or hold an item', () => {
    const rows = [grant({ pluginId: 'a' }), grant({ pluginId: 'b', declared: ['db:full'] })];

    expect(grantRowsWithItems(rows).map((row) => row.pluginId)).toEqual(['b']);
  });

  it('reads a hub that serves no grants as no rows', () => {
    expect(grantRowsWithItems(undefined)).toEqual([]);
  });

  it('names each source layer once', () => {
    const row = grant({
      granted: ['db:full', 'gate:provision'],
      sources: { 'db:full': OPERATOR_FILE, 'gate:provision': OPERATOR_FILE },
    });

    expect(grantSources(row, LAYERS)).toEqual(['operator file']);
  });
});
