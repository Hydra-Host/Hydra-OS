// Pins the summary, the attention list and the plugin detail that the plugins dashboard derives from one
// status document. The fixture holds one case of each attention kind.
import { describe, expect, it } from 'vitest';

import { attentionItems, pluginDetail, statusSummary } from '../plugin-status-view';
import type { PluginContractBinding, PluginStatus, PluginStatusRow } from '../schemas/plugins';

const OPERATOR_FILE = '/etc/hydraos/hydraos.config.json';

function plugin(fields: Partial<PluginStatusRow> & { id: string }): PluginStatusRow {
  return {
    package: `@example/${fields.id}`,
    version: '1.0.0',
    installedIn: 'hub',
    enabled: true,
    reason: 'default-on',
    settingSources: {},
    ignoredSettings: [],
    spokeParts: { zoneController: false, agent: false },
    ...fields,
  };
}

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

const STATUS: PluginStatus = {
  sdkVersion: '1.7.0',
  configLayers: [
    { kind: 'base-preset', spec: '@hydrahost/preset-recommended', version: '1.7.0' },
    { kind: 'operator-file', spec: OPERATOR_FILE },
  ],
  plugins: [
    plugin({
      id: 'geocoder-a',
      reason: 'layer-on',
      layer: OPERATOR_FILE,
      settingSources: { apiKey: 'env:GEOCODER_KEY', region: OPERATOR_FILE },
      ignoredSettings: ['legacyUrl'],
    }),
    plugin({ id: 'geocoder-b', enabled: false, reason: 'not-configured', missingSettings: ['token'] }),
    plugin({ id: 'geocoder-c' }),
    plugin({ id: 'mailer', enabled: false, reason: 'load-failed' }),
  ],
  grants: [
    {
      pluginId: 'geocoder-a',
      declared: ['csp:https://geo.example', 'db:full'],
      granted: ['csp:https://geo.example'],
      missing: ['db:full'],
      sources: { 'csp:https://geo.example': OPERATOR_FILE },
    },
    { pluginId: 'geocoder-c', declared: [], granted: [], missing: [], sources: {} },
  ],
  bindings: [
    binding({ provider: 'geocoder-a', candidates: ['geocoder-a', 'geocoder-c'], reason: 'bind', layer: OPERATOR_FILE }),
    binding({ contract: 'geocoder-a/cache/v1', definedBy: 'geocoder-a' }),
    binding({ contract: 'hydraos/mail/v1', reason: 'owner-fallback', fallback: 'core-smtp' }),
    binding({
      contract: 'hydraos/widgets/v1',
      cardinality: 'many',
      reason: 'every-candidate',
      candidates: ['geocoder-c'],
    }),
  ],
  notices: [
    { level: 'info', code: 'I4', message: 'hydraos/mail/v1 uses the core SMTP fallback' },
    { level: 'warn', code: 'W1', message: 'geocoder-c provides a contract that geocoder-a holds' },
  ],
};

const CLEAN: PluginStatus = {
  ...STATUS,
  plugins: [plugin({ id: 'geocoder-c' })],
  grants: [],
  bindings: [],
  notices: [],
};

describe('attentionItems', () => {
  it('gives one item for each kind, worst level first and then by plugin id', () => {
    expect(attentionItems(STATUS)).toEqual([
      {
        kind: 'missing-grant',
        level: 'error',
        pluginId: 'geocoder-a',
        message: 'geocoder-a declares db:full, which no layer grants.',
      },
      { kind: 'load-failed', level: 'error', pluginId: 'mailer', message: 'The manifest of mailer failed to load.' },
      { kind: 'notice', level: 'warning', code: 'W1', message: 'geocoder-c provides a contract that geocoder-a holds' },
      {
        kind: 'ignored-settings',
        level: 'warning',
        pluginId: 'geocoder-a',
        message: 'geocoder-a does not read these settings: legacyUrl.',
      },
      {
        kind: 'not-configured',
        level: 'warning',
        pluginId: 'geocoder-b',
        message: 'geocoder-b is off: not configured: token.',
      },
      { kind: 'notice', level: 'note', code: 'I4', message: 'hydraos/mail/v1 uses the core SMTP fallback' },
      {
        kind: 'unbound-provider',
        level: 'note',
        pluginId: 'geocoder-c',
        contract: 'hydraos/geocoder/v1',
        message:
          'geocoder-c provides hydraos/geocoder/v1, which geocoder-a holds. Its other contributions stay active.',
      },
    ]);
  });

  it('gives no item for a clean document', () => {
    expect(attentionItems(CLEAN)).toEqual([]);
  });

  it('gives no item for a plugin that is off by default or off in a layer', () => {
    const status: PluginStatus = {
      ...CLEAN,
      plugins: [
        plugin({ id: 'a', enabled: false, reason: 'default-off' }),
        plugin({ id: 'b', enabled: false, reason: 'layer-off', layer: OPERATOR_FILE }),
      ],
    };

    expect(attentionItems(status)).toEqual([]);
  });

  it('gives no item for a reason from a newer hub', () => {
    const row: PluginStatusRow = JSON.parse(JSON.stringify({ ...plugin({ id: 'a' }), reason: 'future-reason' }));

    expect(attentionItems({ ...CLEAN, plugins: [row] })).toEqual([]);
  });

  it('reads a document of a hub that serves no grants', () => {
    const { grants: _grants, ...rest } = STATUS;
    const status: PluginStatus = JSON.parse(JSON.stringify(rest));

    expect(attentionItems(status).map((item) => item.kind)).not.toContain('missing-grant');
    expect(pluginDetail(status, 'geocoder-a')?.grants).toEqual({ granted: [], missing: [] });
  });
});

describe('statusSummary', () => {
  it('counts the plugins, the attention levels and the bound contracts', () => {
    expect(statusSummary(STATUS)).toEqual({
      installed: 4,
      enabled: 2,
      attention: { error: 2, warning: 3, note: 2 },
      contracts: { bound: 3, total: 4 },
      sdkVersion: '1.7.0',
    });
  });
});

describe('pluginDetail', () => {
  it('joins the row, its setting sources, its contracts and its grants', () => {
    expect(pluginDetail(STATUS, 'geocoder-a')).toEqual({
      row: STATUS.plugins[0],
      why: 'on in operator file',
      settings: [
        { key: 'apiKey', source: 'env:GEOCODER_KEY' },
        { key: 'region', source: 'operator file' },
      ],
      contracts: {
        defines: ['geocoder-a/cache/v1'],
        provides: ['hydraos/geocoder/v1'],
        holds: ['hydraos/geocoder/v1'],
        candidateOnly: [],
      },
      grants: {
        granted: [{ item: 'csp:https://geo.example', source: 'operator file' }],
        missing: ['db:full'],
      },
    });
  });

  it('names the holder of a contract that the plugin provides and does not hold', () => {
    expect(pluginDetail(STATUS, 'geocoder-c')?.contracts).toEqual({
      defines: [],
      provides: ['hydraos/geocoder/v1', 'hydraos/widgets/v1'],
      holds: [],
      candidateOnly: [{ contract: 'hydraos/geocoder/v1', holder: 'geocoder-a' }],
    });
  });

  it('gives undefined for an id that the document does not hold', () => {
    expect(pluginDetail(STATUS, 'missing')).toBeUndefined();
  });
});
