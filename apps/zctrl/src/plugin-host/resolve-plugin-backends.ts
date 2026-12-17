import {
  ZONE_CONTROLLER_AGENT_DISPATCH,
  ZONE_CONTROLLER_PLUGIN_KV,
  ZONE_CONTROLLER_PLUGIN_SAGAS,
  type PluginManifest,
} from '@hydrahost/plugin-sdk';
import { Module, type DynamicModule, type Type } from '@nestjs/common';
import type { z } from 'zod';

import { Dispatcher } from '@repo/agent-channel-server';

import { RedisService } from '../common/redis/redis.service.js';
import { registerSagaDef } from '../saga-framework/saga-registry.js';

import { PrefixedZctrlAgentDispatch } from './zctrl-plugin-dispatch.js';
import { PrefixedZctrlPluginKv } from './zctrl-plugin-kv.js';
import { PrefixedZctrlPluginSagas } from './zctrl-plugin-sagas.js';

interface BackendEntry {
  plugin: PluginManifest<z.ZodTypeAny | undefined>;
  enabled: boolean;
}

function hasDefaultExport(mod: { default: Type<unknown> } | Type<unknown>): mod is { default: Type<unknown> } {
  return typeof mod === 'object' && mod !== null && 'default' in mod;
}

function scopedZctrlPluginModule(moduleClass: Type<unknown>, pluginId: string): DynamicModule {
  @Module({})
  class ZctrlPluginScopeModule {}

  const scope: DynamicModule = {
    module: ZctrlPluginScopeModule,
    providers: [
      {
        provide: ZONE_CONTROLLER_PLUGIN_KV,
        useFactory: (redis: RedisService) => new PrefixedZctrlPluginKv(redis, pluginId),
        inject: [RedisService],
      },
      {
        provide: ZONE_CONTROLLER_AGENT_DISPATCH,
        useFactory: (dispatcher: Dispatcher) => new PrefixedZctrlAgentDispatch(dispatcher, pluginId),
        inject: [Dispatcher],
      },
      {
        provide: ZONE_CONTROLLER_PLUGIN_SAGAS,
        useFactory: () => new PrefixedZctrlPluginSagas({ registerSagaDef }, pluginId),
      },
    ],
    exports: [ZONE_CONTROLLER_PLUGIN_KV, ZONE_CONTROLLER_AGENT_DISPATCH, ZONE_CONTROLLER_PLUGIN_SAGAS],
  };
  return {
    module: moduleClass,
    imports: [scope],
  };
}

export async function resolveZctrlPluginBackends(entries: readonly BackendEntry[]): Promise<DynamicModule[]> {
  const resolved: DynamicModule[] = [];
  for (const entry of entries) {
    if (!entry.enabled) continue;
    const thunk = entry.plugin.bridgeModule;
    if (!thunk) continue;
    const mod = await thunk();
    const moduleClass = hasDefaultExport(mod) ? mod.default : mod;
    resolved.push(scopedZctrlPluginModule(moduleClass, entry.plugin.id));
  }
  return resolved;
}
