// Golden render of the doctor from a fixture hub status; proves the figure's cells, sections and that no environment secret prints.
import type { PluginContractBinding, PluginStatus } from '@repo/api-client';
import { renderToString } from 'ink';
import { stripVTControlCharacters } from 'node:util';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PluginStatusView } from '../../../tui/components/plugin-status-view.js';
import { createCliClient } from '../../client.js';
import { getPluginStatus } from '../status.js';

const HUB = 'https://hub.example.com';
const OPERATOR_FILE = '/etc/hydraos/hydraos.config.json';
const SECRETS = { OPENCAGE_API_KEY: 'opencage-golden-secret', MAPBOX_TOKEN: 'mapbox-golden-secret' };
const INERT =
  'plugin acme-scorer provides "acme-crm/lead-scorer/v1", and no enabled plugin or core contract defines it. The provision is inert';
const SDN =
  '"hydraos/sdn-provider/v1" has 2 candidates (arista-cvp, netris). Each record picks one. A record with no choice fails the operation';

function one(
  contract: string,
  fields: Pick<PluginContractBinding, 'provider' | 'reason'> & Partial<PluginContractBinding>,
): PluginContractBinding {
  return { contract, cardinality: 'one', runsOn: 'hub', candidates: [], definedBy: 'hydraos', slots: [], ...fields };
}

const STATUS: PluginStatus = {
  sdkVersion: '1.0.0',
  configLayers: [
    { kind: 'preset', spec: '@hydrahost/preset-recommended', version: '0.1.0' },
    { kind: 'operator-file', spec: OPERATOR_FILE },
    { kind: 'overlay', spec: 'HYDRAOS_PLUGIN_NOMAD_ENABLED' },
  ],
  plugins: [
    {
      id: 'mapbox-geocoding',
      package: '@acme/mapbox-geocoding',
      version: '2.1.0',
      installedIn: 'operator-root',
      enabled: true,
      reason: 'layer-on',
      layer: OPERATOR_FILE,
      settingSources: { token: OPERATOR_FILE },
      ignoredSettings: [],
      spokeParts: { zoneController: false, agent: false },
    },
    {
      id: 'nomad',
      package: '@hydrahost/plugin-nomad',
      version: '0.1.0',
      installedIn: 'hub',
      enabled: false,
      reason: 'layer-off',
      layer: 'HYDRAOS_PLUGIN_NOMAD_ENABLED',
      settingSources: {},
      ignoredSettings: [],
      spokeParts: { zoneController: false, agent: false },
    },
    {
      id: 'opencage-geocoding',
      package: '@acme/opencage-geocoding',
      version: '1.3.2',
      installedIn: 'operator-root',
      enabled: true,
      reason: 'default-on',
      settingSources: { apiKey: 'env:OPENCAGE_API_KEY' },
      ignoredSettings: [],
      spokeParts: { zoneController: false, agent: false },
    },
    {
      id: 'radar-geocoding',
      package: '@hydrahost/plugin-radar-geocoding',
      version: '0.1.0',
      installedIn: 'hub',
      enabled: false,
      reason: 'not-configured',
      missingSettings: ['secretKey'],
      settingSources: {},
      ignoredSettings: [],
      spokeParts: { zoneController: false, agent: false },
    },
  ],
  bindings: [
    one('hello-world/greeter/v1', {
      provider: 'hello-world',
      candidates: ['hello-world'],
      reason: 'only-candidate',
      definedBy: 'hello-world',
    }),
    one('hydraos/billing/v1', { provider: null, reason: 'no-candidate' }),
    one('hydraos/email-transport/v1', { provider: null, reason: 'owner-fallback', fallback: 'core-smtp' }),
    one('hydraos/geocoder/v1', {
      provider: 'mapbox-geocoding',
      candidates: ['mapbox-geocoding', 'opencage-geocoding'],
      reason: 'bind',
      layer: OPERATOR_FILE,
    }),
    one('hydraos/operator-policy/v1', { provider: null, reason: 'owner-fallback', fallback: 'core-designation' }),
    {
      contract: 'greenops-energy/power-source/v1',
      cardinality: 'one-per-key',
      runsOn: 'hub',
      key: 'RARITAN',
      provider: 'raritan-pdu',
      candidates: ['raritan-pdu'],
      reason: 'only-candidate',
      definedBy: 'greenops-energy',
      slots: [],
    },
  ],
  grants: [
    {
      pluginId: 'mapbox-geocoding',
      declared: ['gate:mapbox', 'csp:https://api.mapbox.com'],
      granted: ['gate:mapbox', 'csp:https://api.mapbox.com'],
      missing: [],
      sources: { 'gate:mapbox': '@hydrahost/preset-recommended', 'csp:https://api.mapbox.com': OPERATOR_FILE },
    },
    { pluginId: 'opencage-geocoding', declared: [], granted: [], missing: [], sources: {} },
    { pluginId: 'stale-geocoding', declared: [], granted: ['db:full'], missing: [], sources: { 'db:full': OPERATOR_FILE } },
  ],
  notices: [
    { level: 'info', code: 'I4', message: INERT },
    { level: 'warn', code: 'W1', message: SDN },
  ],
};

let columns = process.stdout.columns;

beforeEach(() => {
  columns = process.stdout.columns;
  process.stdout.columns = 160;
  for (const [name, value] of Object.entries(SECRETS)) vi.stubEnv(name, value);
});

afterEach(() => {
  process.stdout.columns = columns;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function statusFromHub(body: unknown): Promise<PluginStatus> {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })),
  );
  return getPluginStatus(createCliClient(HUB, { apiKey: 'key' }), HUB);
}

function render(status: PluginStatus = STATUS): string[] {
  const output = renderToString(React.createElement(PluginStatusView, { status, hubUrl: HUB }), { columns: 160 });
  return stripVTControlCharacters(output)
    .split('\n')
    .map((line) => line.trimEnd());
}

function cells(lines: string[], first: string): string[] | undefined {
  const line = lines.find((candidate) => candidate.startsWith(`│${first} `));
  return line
    ?.split('│')
    .slice(1, -1)
    .map((cell) => cell.trim());
}

describe('PluginStatusView', () => {
  it('renders the public-preset figure from the hub status', () => {
    const lines = render();

    expect(lines.slice(0, 3)).toEqual([
      'Hub             https://hub.example.com   SDK 1.0.0',
      'Config layers   @hydrahost/preset-recommended@0.1.0 → /etc/hydraos/hydraos.config.json → HYDRAOS_PLUGIN_NOMAD_ENABLED',
      'Plugins         4 installed, 2 enabled',
    ]);
    expect(cells(lines, 'PLUGIN')).toEqual(['PLUGIN', 'VERSION', 'ON', 'WHY', 'SETTINGS FROM']);
    expect(cells(lines, 'mapbox-geocoding')).toEqual([
      'mapbox-geocoding',
      '2.1.0',
      'yes',
      'on in operator file',
      'token: operator file',
    ]);
    expect(cells(lines, 'nomad')).toEqual(['nomad', '0.1.0', 'no', 'off in HYDRAOS_PLUGIN_NOMAD_ENABLED', '']);
    expect(cells(lines, 'opencage-geocoding')).toEqual([
      'opencage-geocoding',
      '1.3.2',
      'yes',
      'on by default',
      'apiKey: env:OPENCAGE_API_KEY',
    ]);
    expect(cells(lines, 'radar-geocoding')).toEqual(['radar-geocoding', '0.1.0', 'no', 'not configured: secretKey', '']);
  });

  it('renders the contract table, the unbound candidates and the notices', () => {
    const lines = render();

    expect(cells(lines, 'CONTRACT')).toEqual(['CONTRACT', 'KIND', 'BOUND', 'WHY']);
    expect(cells(lines, 'hello-world/greeter/v1')).toEqual(['hello-world/greeter/v1', 'one', 'hello-world', 'only candidate']);
    expect(cells(lines, 'hydraos/billing/v1')).toEqual(['hydraos/billing/v1', 'one', '(none)', 'no candidate']);
    expect(cells(lines, 'hydraos/email-transport/v1')).toEqual([
      'hydraos/email-transport/v1',
      'one',
      'core-smtp',
      'owner fallback',
    ]);
    expect(cells(lines, 'hydraos/geocoder/v1')).toEqual([
      'hydraos/geocoder/v1',
      'one',
      'mapbox-geocoding',
      'bind (operator file)',
    ]);
    expect(cells(lines, 'hydraos/operator-policy/v1')).toEqual([
      'hydraos/operator-policy/v1',
      'one',
      'core-designation',
      'owner fallback',
    ]);
    expect(cells(lines, 'greenops-energy/power-source/v1')).toEqual([
      'greenops-energy/power-source/v1',
      'one-per-key',
      'RARITAN → raritan-pdu',
      'only candidate',
    ]);
    const notBound = lines.indexOf('Not bound (other contributions stay active)');
    expect(lines.slice(notBound, notBound + 2)).toEqual([
      'Not bound (other contributions stay active)',
      '  opencage-geocoding   hydraos/geocoder/v1   mapbox-geocoding holds the binding',
    ]);
    const notices = lines.indexOf('Notices');
    expect(lines.slice(notices, notices + 3)).toEqual(['Notices', `  info  ${INERT}`, `  warn  ${SDN}`]);
  });

  it('prints the GRANTS table after CONTRACTS', () => {
    const lines = render();
    const contracts = lines.findIndex((line) => line.startsWith('│CONTRACT '));
    const grants = lines.findIndex((line, index) => index > contracts && line.startsWith('│PLUGIN '));

    expect(contracts).toBeGreaterThan(-1);
    expect(grants).toBeGreaterThan(contracts);
    expect(cells(lines.slice(grants), 'PLUGIN')).toEqual(['PLUGIN', 'GRANTED', 'FROM']);
    expect(cells(lines.slice(grants), 'mapbox-geocoding')).toEqual([
      'mapbox-geocoding',
      'gate:mapbox, csp:https://api.mapbox.com',
      '@hydrahost/preset-recommended, operator file',
    ]);
    expect(cells(lines.slice(grants), 'opencage-geocoding')).toBeUndefined();
    expect(cells(lines.slice(grants), 'stale-geocoding')).toEqual(['stale-geocoding', 'db:full', 'operator file']);
  });

  it('prints no secret from the environment', () => {
    const text = render().join('\n');

    for (const value of Object.values(SECRETS)) expect(text).not.toContain(value);
  });

  it('prints a reason code that it does not know as it is', async () => {
    const status = await statusFromHub({
      ...STATUS,
      plugins: [{ ...STATUS.plugins[1], reason: 'patched' }],
      bindings: [one('hydraos/geocoder/v1', { provider: null, reason: 'explicit-unbound' })],
    });
    const lines = render(status);

    expect(cells(lines, 'nomad')).toEqual(['nomad', '0.1.0', 'no', 'patched', '']);
    expect(cells(lines, 'hydraos/geocoder/v1')).toEqual(['hydraos/geocoder/v1', 'one', '(none)', 'explicit-unbound']);
  });

  it('prints (none) and no candidate for a many contract with no candidates, as the hub boot log does', () => {
    const lines = render({
      ...STATUS,
      bindings: [one('hydraos/sdn-provider/v1', { cardinality: 'many', provider: null, reason: 'every-candidate' })],
    });

    expect(cells(lines, 'hydraos/sdn-provider/v1')).toEqual(['hydraos/sdn-provider/v1', 'many', '(none)', 'no candidate']);
  });

  it('lists the candidates of a many contract, whose records each pick one', () => {
    const lines = render({
      ...STATUS,
      bindings: [
        one('hydraos/sdn-provider/v1', {
          cardinality: 'many',
          provider: null,
          candidates: ['acme-sdn', 'netris'],
          reason: 'every-candidate',
        }),
      ],
    });

    expect(cells(lines, 'hydraos/sdn-provider/v1')).toEqual([
      'hydraos/sdn-provider/v1',
      'many',
      'acme-sdn, netris',
      'each record picks',
    ]);
  });

  it('adds no Not bound line for a keyed contract with several candidates', () => {
    const lines = render({
      ...STATUS,
      bindings: [
        one('hydraos/east-west-fabric/v1', {
          cardinality: 'one-per-key',
          key: 'INFINIBAND',
          provider: 'ufm',
          candidates: ['acme-ib', 'ufm'],
          reason: 'bind',
          layer: OPERATOR_FILE,
        }),
      ],
    });

    expect(cells(lines, 'hydraos/east-west-fabric/v1')).toEqual([
      'hydraos/east-west-fabric/v1',
      'one-per-key',
      'INFINIBAND → ufm',
      'bind (operator file)',
    ]);
    expect(lines).not.toContain('Not bound (other contributions stay active)');
  });

  it('prints (none) for a hub with no config layers', () => {
    const lines = render({ ...STATUS, configLayers: [] });

    expect(lines[1]).toBe('Config layers   (none)');
  });

  it('leaves out the contract table, the grants table, Not bound and Notices when they are empty', () => {
    const lines = render({ ...STATUS, bindings: [], grants: [], notices: [] });

    expect(cells(lines, 'CONTRACT')).toBeUndefined();
    expect(lines.filter((line) => line.startsWith('│PLUGIN '))).toHaveLength(1);
    expect(lines).not.toContain('Not bound (other contributions stay active)');
    expect(lines).not.toContain('Notices');
  });
});
