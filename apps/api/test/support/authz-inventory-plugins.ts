// Plugins that the inventory enables on top of the e2e operator config; their settings are inert values.
// Must run before @hydrahost/plugins-config is imported, which reads the environment once.
import { packageInstalled } from '../hydraos-test-config';

export interface InventoryPlugin {
  id: string;
  package: string;
  settings?: Record<string, unknown>;
  // a tenant read of the plugin that the sweep must find
  probeRoute: string;
}

export const INVENTORY_PLUGINS: readonly InventoryPlugin[] = [
  {
    id: 'commerce',
    package: '@hydrahost/plugin-commerce',
    settings: { apiBaseUrl: 'http://127.0.0.1:1', apiKey: 'sk_inventory', webBaseUrl: 'http://localhost' },
    probeRoute: '/api/v1/plugins/commerce/status',
  },
  {
    id: 'helpdesk-pylon',
    package: '@hydrahost/plugin-helpdesk-pylon',
    settings: { apiToken: 'inventory', accountId: 'inventory', baseUrl: 'http://127.0.0.1:1' },
    probeRoute: '/api/v1/plugins/helpdesk-pylon/organization/support-channel',
  },
  {
    id: 'netbird-zone-access',
    package: '@hydrahost/plugin-netbird-zone-access',
    settings: { apiToken: 'inventory', mode: 'plan', apiBaseUrl: 'http://127.0.0.1:1' },
    probeRoute: '/api/v1/plugins/netbird-zone-access/zones',
  },
  {
    id: 'rediscloud-zone-acl',
    package: '@hydrahost/plugin-rediscloud-zone-acl',
    settings: {
      apiKey: 'inventory',
      apiSecret: 'inventory',
      apiBaseUrl: 'https://127.0.0.1:1/v1',
      subscriptionName: 'inventory',
      databaseName: 'inventory',
      kek: '0'.repeat(64),
      mode: 'plan',
    },
    probeRoute: '/api/v1/plugins/rediscloud-zone-acl/status',
  },
  {
    id: 'nomad',
    package: '@hydrahost/plugin-nomad',
    settings: { address: 'http://127.0.0.1:1', token: 'inventory' },
    probeRoute: '/api/v1/plugins/nomad/status',
  },
  {
    id: 'platform-hosts',
    package: '@hydrahost/plugin-platform-hosts',
    probeRoute: '/api/v1/plugins/platform-hosts/clusters',
  },
];

// Registry plugins that the inventory leaves off; a plugin the registry knows must be enabled by the e2e config, listed above or listed here.
export const EXCLUDED_PLUGINS: Readonly<Record<string, string>> = {
  analytics: 'needs a ClickHouse service that the e2e environment lacks; its routes are not swept',
  'brand-brokkr': 'no hub routes',
  'email-mailgun': 'no hub routes',
  'google-maps-geocoding': 'no hub routes',
  'hubspot-leads': 'public routes only',
  'radar-geocoding': 'no hub routes',
  'salesforce-leads': 'public routes only',
  ufm: 'no hub routes',
};

const overlayVariable = (id: string, kind: 'ENABLED' | 'SETTINGS'): string =>
  `HYDRAOS_PLUGIN_${id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_${kind}`;

// Sets the plugin overlay variables of the installed plugins; the returned function puts the environment back.
export function enableInventoryPlugins(): { enabled: InventoryPlugin[]; restore: () => void } {
  const enabled = INVENTORY_PLUGINS.filter((plugin) => packageInstalled(plugin.package));
  const previous = new Map<string, string | undefined>();
  const set = (name: string, value: string): void => {
    previous.set(name, process.env[name]);
    process.env[name] = value;
  };
  for (const plugin of enabled) {
    set(overlayVariable(plugin.id, 'ENABLED'), 'true');
    if (plugin.settings) set(overlayVariable(plugin.id, 'SETTINGS'), JSON.stringify(plugin.settings));
  }
  return {
    enabled,
    restore: () => {
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    },
  };
}
