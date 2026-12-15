import { buildPluginConfigProviders } from '@hydrahost/plugin-runtime';
import {
  PLUGIN_AUTH_CLIENT,
  PLUGIN_DEVICE_FACTS,
  PLUGIN_ENABLED_IDS,
  PLUGIN_IDENTITY_BINDER,
  PLUGIN_REQUEST_CONTEXT,
  type PluginEnabledIds,
} from '@hydrahost/plugin-sdk';
import { Global, Module, type Provider } from '@nestjs/common';

import pluginsConfig, { pluginCapabilities, type PluginCapabilities } from '@hydrahost/plugins-config';
import { AuthClientModule } from '../auth/auth-client.module';
import { ContextModule } from '../common/context/context.module';
import { PrismaModule } from '../prisma/prisma.module';
import { HostPluginAuthClient } from './host-plugin-auth-client';
import { HostPluginDeviceFacts } from './host-plugin-device-facts';
import { HostPluginGateBus } from './host-plugin-gate-bus';
import { HostPluginGateBusModule } from './host-plugin-gate-bus.module';
import { HostPluginIdentityBinder } from './host-plugin-identity-binder';
import { HostPluginRequestContext } from './host-plugin-request-context';
import { PluginEventBusModule } from './plugin-event-bus.module';
import { hubPluginRouteTable, PLUGIN_ROUTE_TABLE } from './plugin-route-table';
import { PluginSchemaDbFactory } from './plugin-schema-db.factory';

const pluginConfigProviders: Provider[] = buildPluginConfigProviders(pluginsConfig);
const pluginConfigTokens = pluginConfigProviders.map((p) => (typeof p === 'object' && 'provide' in p ? p.provide : p));
const enabledPluginIds: PluginEnabledIds = new Set(
  pluginsConfig.filter((entry) => entry.enabled).map((entry) => entry.plugin.id),
);

const GATE_ALLOWLIST_SEEDED = Symbol.for('@hydrahost/plugin-host/GATE_ALLOWLIST_SEEDED');

export function seedGateAllowlist(
  gateBus: HostPluginGateBus,
  capabilities: ReadonlyMap<string, Pick<PluginCapabilities, 'gates'>>,
  entries: readonly { enabled: boolean; plugin: { id: string } }[],
): HostPluginGateBus {
  for (const entry of entries) {
    if (!entry.enabled) continue;
    gateBus.authorize(entry.plugin.id, capabilities.get(entry.plugin.id)?.gates ?? []);
  }
  return gateBus;
}

@Global()
@Module({
  imports: [PrismaModule, PluginEventBusModule, HostPluginGateBusModule, ContextModule, AuthClientModule],
  providers: [
    PluginSchemaDbFactory,
    HostPluginRequestContext,
    { provide: PLUGIN_REQUEST_CONTEXT, useExisting: HostPluginRequestContext },
    HostPluginIdentityBinder,
    { provide: PLUGIN_IDENTITY_BINDER, useExisting: HostPluginIdentityBinder },
    HostPluginAuthClient,
    { provide: PLUGIN_AUTH_CLIENT, useExisting: HostPluginAuthClient },
    HostPluginDeviceFacts,
    { provide: PLUGIN_DEVICE_FACTS, useExisting: HostPluginDeviceFacts },
    { provide: PLUGIN_ENABLED_IDS, useValue: enabledPluginIds },
    { provide: PLUGIN_ROUTE_TABLE, useValue: hubPluginRouteTable },
    {
      provide: GATE_ALLOWLIST_SEEDED,
      useFactory: (gateBus: HostPluginGateBus) => seedGateAllowlist(gateBus, pluginCapabilities, pluginsConfig),
      inject: [HostPluginGateBus],
    },
    ...pluginConfigProviders,
  ],
  exports: [
    PluginSchemaDbFactory,
    PLUGIN_REQUEST_CONTEXT,
    PLUGIN_IDENTITY_BINDER,
    PLUGIN_AUTH_CLIENT,
    PLUGIN_DEVICE_FACTS,
    PLUGIN_ENABLED_IDS,
    PLUGIN_ROUTE_TABLE,
    PluginEventBusModule,
    AuthClientModule,
    ...pluginConfigTokens,
  ],
})
export class PluginHostModule {}
