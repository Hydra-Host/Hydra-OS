import { Logger, MiddlewareConsumer, Module, type DynamicModule, type Type } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { ScheduleModule } from '@nestjs/schedule';
import { PrismaModule } from './prisma';
import { PrismaClient } from './prisma/prisma.client';

import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { AUTH_SESSION_CACHE_SOURCE, AuthClientModule } from './auth/auth-client.module';
import { AuthModule } from './auth/auth.module';
import { PluginEmailAddressPolicyModule } from './auth/plugin-email-address-policy.module';
import { BmcModule } from './bmc/bmc.module';
import { PluginPhoneHomeModule } from './bmc/plugin-phone-home.module';
import { CommonModule } from './common/common.module';
import { ContextModule } from './common/context/context.module';
import { ContextService } from './common/context/context.service';
import { SecretResponseInterceptor } from './common/secret-response.interceptor';
import { SpaStaticModule } from './common/spa-static.module';
import { DeploymentsModule } from './deployments/deployments.module';
import { DeviceTestRunsModule } from './device-test-runs/device-test-runs.module';
import { EventLogModule } from './event-log/event-log.module';
import { EventLogService } from './event-log/event-log.service';
import { InventoryModule } from './inventory/inventory.module';
import { IpamModule } from './ipam/ipam.module';
import { JobLogsModule } from './job-logs/job-logs.module';
import { JobsModule } from './jobs/jobs.module';
import { LoggerModule } from './logger/logger.module';
import { NotificationsModule } from './notifications/notifications.module';
import { PluginNotificationsModule } from './notifications/plugin-notifications.module';
import { WebhookModule } from './webhook/webhook.module';
import { PluginZctrlSagasHostModule } from './zctrl/plugin-sagas/plugin-zctrl-sagas-host.module';
import { ZctrlModule } from './zctrl/zctrl.module';

import {
  PLUGIN_API_KEY_MINT,
  PLUGIN_AUDIT,
  PLUGIN_DEVICE_TELEMETRY,
  PLUGIN_GATE_BUS,
  PLUGIN_PRISMA_CLIENT,
  PLUGIN_RATE_LIMITER,
  PLUGIN_REDIS_CLIENT,
  PLUGIN_SCHEMA_DB,
  type ContractDeclarations,
  type PluginManifest,
} from '@hydrahost/plugin-sdk';
import pluginsConfig, { contractBindings, pluginCapabilities } from '@hydrahost/plugins-config';
import { BullModule } from '@nestjs/bullmq';
import { ActiveRecordModule } from '@repo/active-record';
import { contract as coreContract } from '@repo/api-client';
import type { AuthClient } from '@repo/auth';
import { DeviceTelemetrySync } from '@repo/lifecycle';
import { getBullMqTelemetry } from '@repo/telemetry';
import type Redis from 'ioredis';
import { AppController } from './app.controller';
import { BgpModule } from './bgp/bgp.module';
import { BulkUpsertModule } from './bulk-upsert/bulk-upsert.module';
import { CircuitsModule } from './circuits/circuits.module';
import { CloudInitTemplatesModule } from './cloud-init-templates/cloud-init-templates.module';
import { CommissioningModule } from './commissioning/commissioning.module';
import { ActiveRecordContextProvider } from './common/context/active-record-context.provider';
import { ContextMiddleware } from './common/context/context.middleware';
import { moduleRoutes } from './common/controller-route-paths';
import { API_DOCS_ROUTES } from './common/docs-paths';
import { HubReadinessModule } from './common/hub-readiness.module';
import { LoggingMiddleware } from './common/logging-middleware';
import { REDIS_CLIENT, RedisModule } from './common/redis';
import { createRedisConnectionConfig } from './common/redis/redis.config';
import { DcimZctrlsModule } from './dcim-zctrls/dcim-zctrls.module';
import { CduModule } from './dcim/cdu/cdu.module';
import { DcimModule } from './dcim/dcim.module';
import { PatchPanelModule } from './dcim/patch-panel/patch-panel.module';
import { PduModule } from './dcim/pdu/pdu.module';
import { RackBrushModule } from './dcim/rack-brush/rack-brush.module';
import { RouterModule } from './dcim/router/router.module';
import { SwitchModule } from './dcim/switch/switch.module';
import { DeviceModelModule } from './device-models/device-model.module';
import { DeviceSecretModule } from './device-secret/device-secret.module';
import { PluginSealedSecretsModule } from './device-secret/plugin-sealed-secrets.module';
import { DeviceTelemetryModule } from './device-telemetry/device-telemetry.module';
import { DeviceTokensModule } from './device-tokens/device-tokens.module';
import { DeviceStatusEffectsModule } from './devices/device-status-effects/device-status-effects.module';
import { DevicesModule } from './devices/devices.module';
import { DnsModule } from './dns/dns.module';
import { EditionModule } from './edition/edition.module';
import { EmailModule } from './email/email.module';
import { PluginEmailModule } from './email/plugin-email.module';
import { EventsModule } from './events/events.module';
import { FacilitiesModule } from './facilities/facilities.module';
import { GeocodingModule } from './geocoding/geocoding.module';
import { HeartbeatMonitorModule } from './heartbeat-monitor/heartbeat-monitor.module';
import { PluginIpamProvisioningModule } from './ipam/plugin-ipam-provisioning.module';
import { LifecycleModule } from './lifecycle/lifecycle.module';
import { PluginLifecycleControlModule } from './lifecycle/plugin-lifecycle-control.module';
import { MaintenanceWindowsModule } from './maintenance-windows/maintenance-windows.module';
import { ManufacturersModule } from './manufacturers/manufacturers.module';
import { OrganizationsModule } from './organizations/organizations.module';
import { PermissionsModule } from './permissions/permissions.module';
import { pluginContractWiring } from './plugin-host/contract-collector';
import { ContractRegistryModule, hubContractDefinitions } from './plugin-host/contract-registry.module';
import { assertNoHostClientInjection, hostModuleClasses } from './plugin-host/host-client-injection';
import { createPluginAudit } from './plugin-host/host-plugin-audit';
import {
  HostPluginGateBusModule,
  PLUGIN_GATE_BUS_SCOPED_FACTORY,
  type ScopedGateBusFactory,
} from './plugin-host/host-plugin-gate-bus.module';
import { createPluginRateLimiter } from './plugin-host/host-plugin-rate-limiter';
import { createNamespacedRedisClient } from './plugin-host/host-plugin-redis-client';
import {
  buildPathAliases,
  contractRoutes,
  describePathAliases,
  hubPathAliasTable,
  type PathAliasSource,
} from './plugin-host/path-alias-table';
import { createPluginApiKeyMint, deniedApiKeyMint } from './plugin-host/plugin-api-key-mint';
import { deniedPrismaClient, missingSchemaDb } from './plugin-host/plugin-db-proxies';
import { createPluginDeviceTelemetry, deniedDeviceTelemetry } from './plugin-host/plugin-device-telemetry';
import { PluginHostModule } from './plugin-host/plugin-host.module';
import {
  assertPluginRoutePolicies,
  buildPluginRoutes,
  type PluginRouteSource,
} from './plugin-host/plugin-route-policy';
import { hubPluginRouteTable } from './plugin-host/plugin-route-table';
import { PluginSchemaDbFactory } from './plugin-host/plugin-schema-db.factory';
import { PluginsMetaController } from './plugin-host/plugins-meta.controller';
import { PluginsMetaService } from './plugin-host/plugins-meta.service';
import { shareScopedModules } from './plugin-host/scoped-module-imports';
import { PluginManagementModule } from './plugin-management/plugin-management.module';
import { ProvisionModule } from './provision/provision.module';
import { RegionsModule } from './regions/regions.module';
import { ReservationsModule } from './reservations/reservations.module';
import { SshKeysModule } from './sshkeys/sshkeys.module';
import { TagModule } from './tags/tag.module';
import { TelemetryModule } from './telemetry/telemetry.module';
import { UsersModule } from './users/users.module';
import { WEB_DIST_DIR } from './web-dist-dir';
import { ZoneCryptoModule } from './zone-crypto/zone-crypto.module';
import { ZoneRedisCredentialModule } from './zone-redis-credential/zone-redis-credential.module';
import { ZonesModule } from './zones/zones.module';

const enabledPluginEntries = pluginsConfig.filter((entry) => entry.enabled);

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    EventEmitterModule.forRoot({ wildcard: true, maxListeners: 20 }),
    ScheduleModule.forRoot(),
    EditionModule,
    ...(process.env.NODE_ENV === 'production' ? [SpaStaticModule.forRoot(WEB_DIST_DIR)] : []),
    ActiveRecordModule.forRoot(PrismaClient, {
      contextProvider: { useExisting: ActiveRecordContextProvider },
    }),
    PluginHostModule,
    ContractRegistryModule,
    ContextModule,
    LoggerModule.forRoot(),
    HubReadinessModule,
    RedisModule,
    AuthModule,
    BgpModule,
    BmcModule,
    BulkUpsertModule,
    ZctrlModule,
    CircuitsModule,
    CloudInitTemplatesModule,
    CommonModule,
    DcimModule,
    DnsModule,
    PduModule,
    CduModule,
    SwitchModule,
    RouterModule,
    PatchPanelModule,
    RackBrushModule,
    DcimZctrlsModule,
    DeviceTelemetryModule,
    DeploymentsModule,
    DeviceModelModule,
    ManufacturersModule,
    DeviceTokensModule,
    DeviceStatusEffectsModule,
    DeviceTestRunsModule,
    DevicesModule,
    EmailModule,
    EventsModule,
    FacilitiesModule,
    GeocodingModule,
    HeartbeatMonitorModule,
    InventoryModule,
    IpamModule,
    JobLogsModule,
    PluginIpamProvisioningModule,
    PermissionsModule,
    PluginManagementModule,
    OrganizationsModule,
    PrismaModule,
    LifecycleModule,
    MaintenanceWindowsModule,
    PluginLifecycleControlModule,
    PluginSealedSecretsModule,
    ZoneRedisCredentialModule,
    NotificationsModule,
    PluginPhoneHomeModule,
    PluginEmailModule,
    PluginEmailAddressPolicyModule,
    PluginNotificationsModule,
    ProvisionModule,
    RegionsModule,
    ReservationsModule,
    SshKeysModule,
    TagModule,
    TelemetryModule,
    CommissioningModule,
    UsersModule,
    EventLogModule,
    JobsModule,
    WebhookModule,
    DeviceSecretModule,
    ZoneCryptoModule,
    ZonesModule,
    BullModule.forRoot({
      connection: (() => {
        const redisConnectionConfig = createRedisConnectionConfig({
          redisUrl: process.env.REDIS_URL,
          redisCaCert: process.env.REDIS_CA_CERT,
          nodeTlsRejectUnauthorized: process.env.NODE_TLS_REJECT_UNAUTHORIZED,
        });

        if (!redisConnectionConfig) {
          throw new Error('REDIS_URL must be defined to configure BullModule');
        }

        return {
          url: redisConnectionConfig.url,
          ...(redisConnectionConfig.tls ? { tls: redisConnectionConfig.tls } : {}),
        };
      })(),
      telemetry: getBullMqTelemetry('brokkr-hub'),
      // Bound job retention; BullMQ keeps completed/failed jobs forever otherwise, and a failure storm fills Redis to maxmemory under noeviction. Applies to all queues unless overridden per add().
      defaultJobOptions: {
        removeOnComplete: { age: 86400, count: 5000 },
        removeOnFail: { age: 604800, count: 20000 },
      },
    }),
  ],
  controllers: [AppController, PluginsMetaController],
  providers: [PluginsMetaService, { provide: APP_INTERCEPTOR, useClass: SecretResponseInterceptor }],
})
export class AppModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(ContextMiddleware, LoggingMiddleware).forRoutes('*');
  }

  static async withPluginBackends(): Promise<DynamicModule> {
    const resolved: DynamicModule[] = [];
    const routeSources: PluginRouteSource[] = [];
    const aliasSources: PathAliasSource[] = [];
    const host = { modules: await hostModuleClasses(AppModule), client: PrismaClient };
    for (const entry of enabledPluginEntries) {
      aliasSources.push({ pluginId: entry.plugin.id, declared: entry.plugin.pathAliases });
      const thunk = entry.plugin.backendModule;
      if (!thunk) continue;
      const mod = await thunk();
      const moduleClass = ('default' in mod ? mod.default : mod) as Type<unknown>;
      const dataAccess = pluginCapabilities.get(entry.plugin.id)?.dataAccess === true;
      await assertNoHostClientInjection({ pluginId: entry.plugin.id, moduleClass, dataAccess }, host);
      // Bind PLUGIN_GATE_BUS to the trusted manifest id, never plugin-asserted — a plugin must not veto another's gates.
      resolved.push(AppModule.scopedPluginModule(moduleClass, entry.plugin.id, entry.plugin));
      routeSources.push({
        pluginId: entry.plugin.id,
        manifest: entry.plugin,
        moduleClass,
        publicRoutes: pluginCapabilities.get(entry.plugin.id)?.publicRoutes ?? [],
      });
    }
    const report = await buildPluginRoutes(routeSources);
    assertPluginRoutePolicies(report, new Logger('PluginRoutes'));
    hubPluginRouteTable.load(report.routes);
    if (process.env.STACKS_ENABLED === 'true') {
      const { StackModule } = await import('./stack/stack.module');
      resolved.push({ module: StackModule });
    }
    // the tree that Nest builds, so the alias check also sees a hub route that is not in the core contract
    const hubRoutes = await moduleRoutes({ module: AppModule, imports: resolved });
    // main.ts mounts the API docs on the HTTP adapter, outside that tree
    const served = [...report.routes, ...contractRoutes(coreContract), ...hubRoutes, ...API_DOCS_ROUTES];
    const aliases = buildPathAliases(aliasSources, served);
    describePathAliases(aliases, new Date(), new Logger('PathAliases'));
    hubPathAliasTable.load(aliases);
    return {
      module: AppModule,
      imports: resolved,
    };
  }

  private static scopedPluginModule(
    moduleClass: Type<unknown>,
    pluginId: string,
    manifest: ContractDeclarations & Pick<PluginManifest, 'schemaName' | 'dataAccess'>,
  ): DynamicModule {
    const contracts = pluginContractWiring(pluginId, manifest, contractBindings, hubContractDefinitions);
    const scoped = [
      AppModule.scopedGateBusModule(pluginId),
      AppModule.scopedRedisModule(pluginId),
      AppModule.scopedAuditModule(pluginId),
      AppModule.scopedDbModule(pluginId, manifest),
      AppModule.scopedApiKeyMintModule(pluginId),
      AppModule.scopedDeviceTelemetryModule(pluginId),
      PluginZctrlSagasHostModule.scopedFor(pluginId),
      contracts.contractsModule,
    ];
    shareScopedModules(moduleClass, scoped);
    return {
      module: moduleClass,
      imports: scoped,
      providers: [contracts.collector],
    };
  }

  private static scopedDbModule(
    pluginId: string,
    manifest: Pick<PluginManifest, 'schemaName' | 'dataAccess'>,
  ): DynamicModule {
    const ScopedDbModule = class {};
    Object.defineProperty(ScopedDbModule, 'name', { value: `ScopedDbModule(${pluginId})` });
    const schemaName = manifest.schemaName;
    return {
      module: ScopedDbModule,
      providers: [
        pluginCapabilities.get(pluginId)?.dataAccess === true
          ? { provide: PLUGIN_PRISMA_CLIENT, useExisting: PrismaClient }
          : { provide: PLUGIN_PRISMA_CLIENT, useValue: deniedPrismaClient(pluginId) },
        schemaName === undefined
          ? { provide: PLUGIN_SCHEMA_DB, useValue: missingSchemaDb(pluginId) }
          : {
              provide: PLUGIN_SCHEMA_DB,
              useFactory: (factory: PluginSchemaDbFactory) => factory.clientFor(pluginId, schemaName),
              inject: [PluginSchemaDbFactory],
            },
      ],
      exports: [PLUGIN_PRISMA_CLIENT, PLUGIN_SCHEMA_DB],
    };
  }

  private static scopedApiKeyMintModule(pluginId: string): DynamicModule {
    const ScopedApiKeyMintModule = class {};
    Object.defineProperty(ScopedApiKeyMintModule, 'name', { value: `ScopedApiKeyMintModule(${pluginId})` });
    const allowed = pluginCapabilities.get(pluginId)?.dataAccess === true;
    return {
      module: ScopedApiKeyMintModule,
      imports: allowed ? [AuthClientModule] : [],
      providers: [
        ...(allowed
          ? [
              {
                provide: PLUGIN_API_KEY_MINT,
                useFactory: (authClient: AuthClient) => createPluginApiKeyMint(authClient, pluginId),
                inject: ['AUTH_CLIENT'],
              },
              { provide: 'AUTH_SESSION_CACHE', useExisting: AUTH_SESSION_CACHE_SOURCE },
            ]
          : [{ provide: PLUGIN_API_KEY_MINT, useValue: deniedApiKeyMint(pluginId) }]),
      ],
      exports: allowed ? ['AUTH_SESSION_CACHE', PLUGIN_API_KEY_MINT] : [PLUGIN_API_KEY_MINT],
    };
  }

  private static scopedDeviceTelemetryModule(pluginId: string): DynamicModule {
    const ScopedDeviceTelemetryModule = class {};
    Object.defineProperty(ScopedDeviceTelemetryModule, 'name', { value: `ScopedDeviceTelemetryModule(${pluginId})` });
    const allowed = pluginCapabilities.get(pluginId)?.dataAccess === true;
    return {
      module: ScopedDeviceTelemetryModule,
      providers: [
        allowed
          ? {
              provide: PLUGIN_DEVICE_TELEMETRY,
              useFactory: (sync: DeviceTelemetrySync) => createPluginDeviceTelemetry(sync),
              inject: [DeviceTelemetrySync],
            }
          : { provide: PLUGIN_DEVICE_TELEMETRY, useValue: deniedDeviceTelemetry(pluginId) },
      ],
      exports: [PLUGIN_DEVICE_TELEMETRY],
    };
  }

  private static scopedRedisModule(pluginId: string): DynamicModule {
    const ScopedRedisModule = class {};
    Object.defineProperty(ScopedRedisModule, 'name', { value: `ScopedRedisModule(${pluginId})` });
    return {
      module: ScopedRedisModule,
      providers: [
        {
          provide: PLUGIN_REDIS_CLIENT,
          useFactory: (redis: Redis) => createNamespacedRedisClient(redis, pluginId),
          inject: [REDIS_CLIENT],
        },
        {
          provide: PLUGIN_RATE_LIMITER,
          useFactory: (redis: Redis) => createPluginRateLimiter(redis, pluginId),
          inject: [REDIS_CLIENT],
        },
      ],
      exports: [PLUGIN_RATE_LIMITER, PLUGIN_REDIS_CLIENT],
    };
  }

  private static scopedGateBusModule(pluginId: string): DynamicModule {
    const ScopedGateBusModule = class {};
    Object.defineProperty(ScopedGateBusModule, 'name', { value: `ScopedGateBusModule(${pluginId})` });
    return {
      module: ScopedGateBusModule,
      imports: [HostPluginGateBusModule],
      providers: [
        {
          provide: PLUGIN_GATE_BUS,
          useFactory: (scopedFor: ScopedGateBusFactory) => scopedFor(pluginId),
          inject: [PLUGIN_GATE_BUS_SCOPED_FACTORY],
        },
      ],
      exports: [PLUGIN_GATE_BUS],
    };
  }

  private static scopedAuditModule(pluginId: string): DynamicModule {
    const ScopedAuditModule = class {};
    Object.defineProperty(ScopedAuditModule, 'name', { value: `ScopedAuditModule(${pluginId})` });
    return {
      module: ScopedAuditModule,
      providers: [
        {
          provide: PLUGIN_AUDIT,
          useFactory: (eventLog: EventLogService, context: ContextService) =>
            createPluginAudit(eventLog, context, pluginId),
          inject: [EventLogService, ContextService],
        },
      ],
      exports: [PLUGIN_AUDIT],
    };
  }
}
