import type { PluginStatus } from '@repo/api-client';

export const OPERATOR_FILE = '/etc/hydraos/plugins.json';

export const STATUS: PluginStatus = {
  sdkVersion: '1.7.0',
  configLayers: [
    { kind: 'base-preset', spec: '@hydrahost/preset-recommended', version: '1.7.0' },
    { kind: 'operator-file', spec: OPERATOR_FILE },
  ],
  plugins: [
    {
      id: 'geocoder-a',
      package: '@acme/geocoder-a',
      version: '2.0.0',
      installedIn: 'operator-root',
      enabled: true,
      reason: 'layer-on',
      layer: OPERATOR_FILE,
      settingSources: { apiKey: 'env:GEOCODER_KEY' },
      ignoredSettings: ['legacyUrl'],
      spokeParts: { zoneController: false, agent: false },
    },
    {
      id: 'geocoder-b',
      package: '@acme/geocoder-b',
      version: '1.0.0',
      installedIn: 'hub',
      enabled: false,
      reason: 'not-configured',
      missingSettings: ['token'],
      settingSources: {},
      ignoredSettings: [],
      spokeParts: { zoneController: false, agent: false },
    },
  ],
  grants: [
    {
      pluginId: 'geocoder-a',
      declared: ['csp:https://geo.example', 'db:full'],
      granted: ['csp:https://geo.example'],
      missing: ['db:full'],
      sources: { 'csp:https://geo.example': '@hydrahost/preset-recommended' },
    },
  ],
  bindings: [
    {
      contract: 'hydraos/geocoder/v1',
      cardinality: 'one',
      runsOn: 'hub',
      provider: 'geocoder-a',
      candidates: ['geocoder-a', 'geocoder-c'],
      reason: 'bind',
      layer: OPERATOR_FILE,
      definedBy: 'hydraos',
      slots: [],
    },
    {
      contract: 'hydraos/mail/v1',
      cardinality: 'one',
      runsOn: 'hub',
      provider: null,
      candidates: [],
      reason: 'no-candidate',
      definedBy: 'hydraos',
      slots: [],
    },
  ],
  notices: [{ level: 'warn', code: 'W1', message: 'geocoder-c provides a contract that geocoder-a holds' }],
};

export function rowOf(text: string): HTMLElement {
  const cell = [...document.querySelectorAll('td')].find((candidate) => candidate.textContent?.includes(text));
  const row = cell?.closest('tr');
  if (!row) throw new Error(`no table row holds ${text}`);
  return row;
}
