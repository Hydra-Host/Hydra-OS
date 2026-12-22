// Pins the WHY text that the doctor prints for every status reason code, and the plugin table at 120 columns.
import { pluginWhy, type PluginConfigLayer, type PluginGrantRow, type PluginStatusRow } from '@repo/api-client';
import { describe, expect, it } from 'vitest';
import { buildRow, computeWidths } from '../../../tui/components/table-renderer.js';
import { grantColumns, pluginColumns } from '../columns.js';

const OPERATOR_FILE = '/etc/hydraos/hydraos.config.json';
const LAYERS: PluginConfigLayer[] = [{ kind: 'operator-file', spec: OPERATOR_FILE }];

function row(fields: Pick<PluginStatusRow, 'reason'> & Partial<PluginStatusRow>): PluginStatusRow {
  return {
    id: 'p',
    package: '@example/plugin-p',
    version: '1.0.0',
    installedIn: 'hub',
    enabled: false,
    settingSources: {},
    ignoredSettings: [],
    spokeParts: { zoneController: false, agent: false },
    ...fields,
  };
}

describe('pluginWhy', () => {
  it.each<[string, PluginStatusRow, string]>([
    ['default-on', row({ reason: 'default-on' }), 'on by default'],
    ['configured', row({ reason: 'configured' }), 'on: settings are complete'],
    ['layer-on', row({ reason: 'layer-on', layer: OPERATOR_FILE }), 'on in operator file'],
    ['default-off', row({ reason: 'default-off' }), 'off by default'],
    ['layer-off', row({ reason: 'layer-off', layer: 'HYDRAOS_PLUGIN_P_ENABLED' }), 'off in HYDRAOS_PLUGIN_P_ENABLED'],
    [
      'not-configured with missing settings',
      row({ reason: 'not-configured', missingSettings: ['token', 'region'] }),
      'not configured: token, region',
    ],
    [
      'not-configured with no missing setting',
      row({ reason: 'not-configured', missingSettings: [] }),
      'not configured',
    ],
    ['load-failed', row({ reason: 'load-failed' }), 'off: its manifest failed to load'],
    ['no-hub-backend', row({ reason: 'no-hub-backend' }), 'off: no hub backend'],
  ])('prints the why text for %s', (_label, input, text) => {
    expect(pluginWhy(input, LAYERS)).toBe(text);
  });
});

describe('pluginColumns', () => {
  it('shows every plugin id in full when the table shrinks to 120 columns', () => {
    const rows = [
      row({
        id: 'operator-bridge-requests',
        reason: 'default-on',
        enabled: true,
        settingSources: { adminOrganizationId: 'env:HYDRAOS_OPERATOR_ORG_ID' },
      }),
      row({
        id: 'analytics',
        reason: 'configured',
        enabled: true,
        settingSources: {
          clickhouseHost: 'env:CLICKHOUSE_HOST',
          clickhouseUser: 'env:CLICKHOUSE_USER',
          clickhousePassword: 'env:CLICKHOUSE_PASSWORD',
        },
      }),
    ];
    const columns = pluginColumns(LAYERS);
    const widths = computeWidths(columns, rows, 120);
    const lines = rows.map((entry) =>
      buildRow(
        columns.map((column) => column.accessor(entry)),
        widths,
        '│',
      ),
    );

    expect(lines[0]).toContain('│operator-bridge-requests ');
    expect(lines.every((line) => line.length === 120)).toBe(true);
  });
});

describe('grantColumns', () => {
  it('renders one grants row per plugin with the layer label', () => {
    const rows: PluginGrantRow[] = [
      {
        pluginId: 'webvm-terminal',
        declared: ['gate:webvm', 'csp:https://cdn.example.com'],
        granted: ['gate:webvm', 'csp:https://cdn.example.com'],
        missing: [],
        sources: { 'gate:webvm': '@hydrahost/preset-recommended', 'csp:https://cdn.example.com': OPERATOR_FILE },
      },
      { pluginId: 'nomad', declared: ['db:full'], granted: ['db:full'], missing: [], sources: { 'db:full': OPERATOR_FILE } },
    ];
    const columns = grantColumns(LAYERS);
    const cells = rows.map((entry) => columns.map((column) => column.accessor(entry)));

    expect(columns.map((column) => column.header)).toEqual(['PLUGIN', 'GRANTED', 'FROM']);
    expect(cells).toEqual([
      ['webvm-terminal', 'gate:webvm, csp:https://cdn.example.com', '@hydrahost/preset-recommended, operator file'],
      ['nomad', 'db:full', 'operator file'],
    ]);
  });

  it('keeps the FROM column whole at 120 columns when one plugin holds a long grant list', () => {
    const items = Array.from({ length: 12 }, (_, index) => `csp:https://host-${index}.example.com`);
    const from = 'HYDRAOS_PLUGIN_LENDER_DEVICE_ASSOCIATIONS_GRANTS';
    const rows: PluginGrantRow[] = [
      {
        pluginId: 'lender-device-associations',
        declared: items,
        granted: items,
        missing: [],
        sources: Object.fromEntries(items.map((item) => [item, from])),
      },
    ];
    const columns = grantColumns(LAYERS);
    const widths = computeWidths(columns, rows, 120);

    expect(widths[0]).toBe('lender-device-associations'.length + 2);
    expect(widths[2]).toBe(from.length + 2);
    expect(widths.reduce((sum, width) => sum + width, 0) + columns.length + 1).toBe(120);
  });
});
