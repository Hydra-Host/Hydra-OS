// builds the hub app that the path alias HTTP specs of the moved admin domains share: one installed plugin behind the two
// real global guards under a bound staff policy, its route table, its path aliases, and API key and session identities made of fakes.
import { createRequire } from 'node:module';
import {
  getPluginConfigToken,
  organizationSsoProviderId,
  PLUGIN_PRISMA_CLIENT,
  PLUGIN_REQUEST_CONTEXT,
  type PluginManifest,
} from '@hydrahost/plugin-sdk';
import {
  type MiddlewareConsumer,
  Module,
  type NestModule,
  type Provider,
  type Type,
  type ValueProvider,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { RbacResolverService } from '@repo/auth/rbac';
import type { Server } from 'http';
import { AuthRepository } from 'src/auth/auth.repo';
import { UnifiedIdentityGuard } from 'src/auth/unified-identity.guard';
import { ssoStaffRuleFor } from 'src/common/authz/__test__/staff-rule-test-helpers';
import { OperatorAudienceService } from 'src/common/authz/operator-audience';
import { DesignationOperatorPolicy, OPERATOR_POLICY } from 'src/common/authz/operator-policy';
import { type HubStaffPolicy, STAFF_POLICY } from 'src/common/authz/staff-policy';
import { ContextMiddleware } from 'src/common/context/context.middleware';
import { ContextService } from 'src/common/context/context.service';
import { STAFF_HOST, type StaffHost } from 'src/common/staff-host';
import { PrismaClient } from 'src/prisma/prisma.client';
import { afterAll, beforeAll, type Mock, vi } from 'vitest';

import { HostPluginRequestContext } from '../host-plugin-request-context';
import { buildPathAliases, PathAliasTable } from '../path-alias-table';
import { applyPathAliases, type PathAliasHit } from '../path-alias.middleware';
import { PluginRouteAudienceGuard } from '../plugin-route-audience.guard';
import { buildPluginRoutes, type PluginRouteReport } from '../plugin-route-policy';
import { PLUGIN_ROUTE_TABLE, PluginRouteTable } from '../plugin-route-table';

export const KEY_OWNER_EMAIL = 'client@example.com';

export function loadInstalledPlugin<T>(specifier: string): T | undefined {
  try {
    return createRequire(__filename)(specifier);
  } catch {
    return undefined;
  }
}

export interface PathAliasPluginUnderTest {
  manifest: PluginManifest;
  moduleClass: Type<unknown>;
  /** needed only when a spec replaces the service */
  serviceClass?: Type<unknown>;
  publicRoutes: readonly string[];
}

export const STAFF_HOSTNAME = 'staff.example.test';

const STAFF_HOST_FIXTURE: StaffHost = {
  origin: `http://${STAFF_HOSTNAME}`,
  host: STAFF_HOSTNAME,
  protocol: 'http',
  customerBaseUrl: 'http://app.example.test',
};

export interface PathAliasHttpHarnessOptions {
  plugin: PathAliasPluginUnderTest | undefined;
  /** replaces the service of the plugin; omit it to run the real service behind its gate */
  service?: object;
  staffOrganizationId: string;
  pluginConfig: object;
  defaultRoleKeys: readonly string[];
  hostProviders?: ValueProvider[];
  keyName?: string;
}

export interface ApiKeyOptions {
  roleKeys?: readonly string[];
  operatorScopeGranted?: boolean;
  ownerBanned?: boolean;
}

export interface SessionOptions {
  roleKeys?: readonly string[];
  /** a session that the SSO provider of the staff organization created, sent to the staff hostname */
  staff?: boolean;
}

export interface PathAliasHttpHarness {
  readonly server: Server;
  readonly report: PluginRouteReport;
  keyOf(organizationId: string, options?: ApiKeyOptions): void;
  /** a key that the auth client refuses: expired, revoked or unknown */
  invalidKey(): void;
  /** signs in a session; send the cookie header and, for a staff session, the host header too */
  sessionOf(organizationId: string, options?: SessionOptions): { headers: Record<string, string> };
  recordHit: Mock<(hit: PathAliasHit) => void>;
  resolveEffectivePermissions: Mock<RbacResolverService['resolveEffectivePermissions']>;
}

@Module({})
class HostFixtureModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(ContextMiddleware).forRoutes('*');
  }
}

export function usePathAliasHttpHarness({
  plugin,
  service,
  staffOrganizationId,
  pluginConfig,
  defaultRoleKeys,
  hostProviders = [],
  keyName = 'admin client',
}: PathAliasHttpHarnessOptions): PathAliasHttpHarness {
  let app: NestExpressApplication | undefined;
  let server: Server;
  let report: PluginRouteReport;
  const verifyApiKey = vi.fn();
  const getSession = vi.fn().mockResolvedValue(null);
  const findApiKey = vi.fn();
  const findOrganizationMember = vi.fn();
  const resolveEffectivePermissions = vi.fn<RbacResolverService['resolveEffectivePermissions']>();
  const holdsOperatorScope = vi.fn<RbacResolverService['holdsOperatorScope']>().mockResolvedValue(true);
  const recordHit = vi.fn<(hit: PathAliasHit) => void>();

  beforeAll(async () => {
    if (!plugin) return;
    const { manifest } = plugin;
    report = await buildPluginRoutes([
      { pluginId: manifest.id, manifest, moduleClass: plugin.moduleClass, publicRoutes: plugin.publicRoutes },
    ]);
    const routes = new PluginRouteTable();
    routes.load(report.routes);
    const aliases = new PathAliasTable();
    aliases.load(buildPathAliases([{ pluginId: manifest.id, declared: manifest.pathAliases }], report.routes));

    const staffPolicy: HubStaffPolicy = { ...ssoStaffRuleFor(staffOrganizationId), isBound: () => true };
    const hostValues: ValueProvider[] = [
      { provide: STAFF_HOST, useValue: STAFF_HOST_FIXTURE },
      { provide: STAFF_POLICY, useValue: staffPolicy },
      { provide: PLUGIN_PRISMA_CLIENT, useValue: {} },
      ...hostProviders,
      { provide: getPluginConfigToken(manifest.id), useValue: pluginConfig },
    ];
    const hostFixtureProviders: Provider[] = [
      ContextService,
      { provide: OPERATOR_POLICY, useClass: DesignationOperatorPolicy },
      { provide: PLUGIN_REQUEST_CONTEXT, useClass: HostPluginRequestContext },
      ...hostValues,
    ];

    const testingModule = Test.createTestingModule({
      imports: [
        {
          module: HostFixtureModule,
          global: true,
          providers: hostFixtureProviders,
          exports: [
            ContextService,
            OPERATOR_POLICY,
            PLUGIN_REQUEST_CONTEXT,
            ...hostValues.map(({ provide }) => provide),
          ],
        },
        plugin.moduleClass,
      ],
      providers: [
        { provide: APP_GUARD, useClass: UnifiedIdentityGuard },
        { provide: APP_GUARD, useClass: PluginRouteAudienceGuard },
        { provide: PLUGIN_ROUTE_TABLE, useValue: routes },
        { provide: 'AUTH_CLIENT', useValue: { api: { getSession, verifyApiKey } } },
        {
          provide: AuthRepository,
          useValue: { findOrganizationMember, findStrictSsoGate: vi.fn().mockResolvedValue(null) },
        },
        { provide: PrismaClient, useValue: { apiKey: { findUnique: findApiKey } } },
        { provide: RbacResolverService, useValue: { resolveEffectivePermissions, holdsOperatorScope } },
        { provide: OperatorAudienceService, useClass: OperatorAudienceService },
        { provide: ConfigService, useValue: { get: () => 'true' } },
        { provide: 'LoggerServiceUnifiedIdentityGuard', useValue: { error: vi.fn(), warn: vi.fn() } },
      ],
    });
    const moduleRef = await (service === undefined || plugin.serviceClass === undefined
      ? testingModule
      : testingModule.overrideProvider(plugin.serviceClass).useValue(service)
    ).compile();

    app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false });
    applyPathAliases(app, aliases, {
      now: () => new Date('2026-12-01T00:00:00Z'),
      recordHit,
      logger: { log: vi.fn() },
    });
    await app.listen(0, '127.0.0.1');
    server = app.getHttpServer();
  });

  afterAll(async () => {
    await app?.close();
  });

  function keyOf(
    organizationId: string,
    { roleKeys = defaultRoleKeys, operatorScopeGranted = true, ownerBanned = false }: ApiKeyOptions = {},
  ): void {
    verifyApiKey.mockResolvedValue({
      valid: true,
      error: null,
      key: { id: 'key-1', referenceId: 'user-1', name: keyName },
    });
    findApiKey.mockResolvedValue({ organizationId, permissions: null, operatorScopeGranted, enabled: true });
    resolveEffectivePermissions.mockImplementation(async (_roleId, options) =>
      options?.operatorAudience === true ? new Set(roleKeys) : new Set<string>(),
    );
    findOrganizationMember.mockResolvedValue({
      role: 'member',
      assignedRoleId: 'role-member',
      user: { id: 'user-1', email: KEY_OWNER_EMAIL, banned: ownerBanned, banExpires: null },
      organization: { id: organizationId, deletedAt: null, isInstanceOperator: false },
    });
  }

  function invalidKey(): void {
    verifyApiKey.mockResolvedValue({ valid: false, error: { code: 'KEY_EXPIRED', message: 'API key has expired' } });
  }

  function sessionOf(
    organizationId: string,
    { roleKeys = defaultRoleKeys, staff = false }: SessionOptions = {},
  ): { headers: Record<string, string> } {
    getSession.mockResolvedValue({
      user: { id: 'user-1', email: KEY_OWNER_EMAIL },
      session: {
        activeOrganizationId: organizationId,
        createdAt: new Date(),
        ssoProviderId: staff ? organizationSsoProviderId(organizationId) : null,
        staffHost: staff,
      },
    });
    resolveEffectivePermissions.mockImplementation(async (_roleId, options) =>
      options?.operatorAudience === true ? new Set(roleKeys) : new Set<string>(),
    );
    holdsOperatorScope.mockResolvedValue(roleKeys.length > 0);
    findOrganizationMember.mockResolvedValue({
      organizationId,
      role: 'member',
      assignedRoleId: 'role-member',
      user: { id: 'user-1', email: KEY_OWNER_EMAIL, banned: false, banExpires: null },
      organization: { id: organizationId, deletedAt: null, isInstanceOperator: false },
    });
    return { headers: staff ? { cookie: 'session=1', host: STAFF_HOSTNAME } : { cookie: 'session=1' } };
  }

  return {
    get server() {
      return server;
    },
    get report() {
      return report;
    },
    keyOf,
    invalidKey,
    sessionOf,
    recordHit,
    resolveEffectivePermissions,
  };
}
