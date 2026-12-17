import { definePlugin, type PluginPermissionDefinition } from '@hydrahost/plugin-sdk';

type PluginsConfigModule = typeof import('@hydrahost/plugins-config');

const FIXTURE_OPERATOR_RESOURCE = 'fixture-ops';

const permissions: PluginPermissionDefinition[] = [
  {
    resource: FIXTURE_OPERATOR_RESOURCE,
    action: 'read',
    description: 'Read the fixture operator resource',
    audit: 'read-only',
    scope: 'operator',
  },
  {
    resource: FIXTURE_OPERATOR_RESOURCE,
    action: 'ban',
    description: 'Ban on the fixture operator resource',
    audit: 'mutating',
    scope: 'operator',
  },
];

// the public tree installs no plugin with an operator-scope key, so the registry gets one here
export function withOperatorScopeFixture(actual: PluginsConfigModule): PluginsConfigModule {
  const plugin = definePlugin({ id: 'fixture-ops', version: '0.0.0', permissions });
  return { ...actual, default: [...actual.default, { plugin, enabled: false, settings: undefined }] };
}
