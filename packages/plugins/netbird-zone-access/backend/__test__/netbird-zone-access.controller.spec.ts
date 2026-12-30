import type { PluginOperatorPolicy, PluginRequestContext } from '@hydrahost/plugin-sdk';
import { PLUGIN_OPERATOR_ADMIN_ORG, PluginOperatorGuard } from '@hydrahost/plugin-sdk/nest';
import { createTestRequestContext } from '@hydrahost/plugin-sdk/testing';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { GUARDS_METADATA, MODULE_METADATA } from '@nestjs/common/constants';
import { describe, expect, it, vi } from 'vitest';

import type {
  ZoneControllerSetupKeyResponse,
  GrantResponse,
  NetbirdZoneAccessConfig,
  NetbirdZoneSummary,
  PlanResult,
  ReconcileAllResult,
  ReconcileResult,
} from '../../schemas';
import { NetbirdZoneAccessController } from '../netbird-zone-access.controller';
import { NETBIRD_OPERATOR_ADMIN_ORG_PROVIDER, NetbirdZoneAccessModule } from '../netbird-zone-access.module';

const OPERATOR_ORG = '99999999-9999-4999-8999-999999999999';
const ADMIN_ORG = '77777777-7777-4777-8777-777777777777';
const TENANT_ORG = '88888888-8888-4888-8888-888888888888';
const TENANT_ZONE = '33333333-3333-4333-8333-333333333333';
const TENANT_ZCTRL = '55555555-5555-4555-8555-555555555555';
const USER = 'user-1';
const EMAIL = 'user@example.com';
const ALL_ACTIONS = ['read', 'reconcile', 'mint-setup-key', 'request-grant'];
const ROLES: PluginRequestContext['role'][] = ['Owner', 'Admin'];

const ZONES: NetbirdZoneSummary[] = [
  { id: TENANT_ZONE, name: 'zone-a', organizationName: 'Tenant', deletedAt: null },
];
const PASS: ReconcileAllResult = {
  mode: 'apply',
  results: [],
  errors: [],
  deferredZoneIds: [],
  stuckZoneIds: [],
  unknownZoneIds: [],
};
const RESULT: ReconcileResult = {
  zoneId: TENANT_ZONE,
  createdKinds: ['zoneGroup'],
  updatedKinds: [],
  deletedKinds: [],
  tornDown: false,
};
const PLAN: PlanResult = { ...RESULT, plan: [{ op: 'create', target: 'group', name: 'Brokkr Zone (a1b2c3) - zone-a' }] };
const MINTED: ZoneControllerSetupKeyResponse = {
  zoneId: TENANT_ZONE,
  bridgeId: TENANT_ZCTRL,
  setupKey: 'nb-plaintext-bridge-key',
  managementUrl: 'https://netbird.example.com',
  expiresAt: new Date('2099-01-01T00:00:00Z'),
};
const GRANT: GrantResponse = {
  id: '11111111-1111-4111-8111-111111111111',
  zoneId: TENANT_ZONE,
  setupKey: 'nb-plaintext-grant-key',
  expiresAt: new Date('2099-01-01T00:00:00Z'),
};

interface Caller {
  organizationId: string;
  isInstanceOperator: boolean;
}

const INSTANCE_OPERATOR: Caller = { organizationId: OPERATOR_ORG, isInstanceOperator: true };
const ADMIN_ORG_MEMBER: Caller = { organizationId: ADMIN_ORG, isInstanceOperator: false };
const TENANT: Caller = { organizationId: TENANT_ORG, isInstanceOperator: false };

const OPERATORS: Array<[string, Caller]> = [
  ['the instance operator', INSTANCE_OPERATOR],
  ['a member of the admin organization on a hub where no organization is an instance operator', ADMIN_ORG_MEMBER],
];

function makeCtx(role: PluginRequestContext['role'], caller: Caller, actions: string[]) {
  const refuse = () => {
    throw new ForbiddenException('This action is restricted to the instance operator');
  };
  return createTestRequestContext({
    userId: USER,
    email: EMAIL,
    firstName: 'A',
    lastName: 'B',
    organizationId: caller.organizationId,
    role,
    isInstanceOperator: caller.isInstanceOperator,
    requirePermission: vi.fn((resource: string, action: string) => {
      if (resource !== 'netbird' || !actions.includes(action)) {
        throw new ForbiddenException(`Missing permission: ${resource}:${action}`);
      }
    }),
    requireInstanceOperator: vi.fn(() => {
      if (!caller.isInstanceOperator) refuse();
    }),
    requireOperator: vi.fn((policy?: PluginOperatorPolicy) => {
      if (caller.isInstanceOperator) return;
      const adminOrganizationId = policy?.adminOrganizationId ?? '';
      if (adminOrganizationId !== '' && caller.organizationId === adminOrganizationId) return;
      refuse();
    }),
    requireSessionAuth: vi.fn(),
  });
}

function makeMocks() {
  return {
    jitGrant: { requestGrant: vi.fn().mockResolvedValue(GRANT), listGrants: vi.fn().mockResolvedValue([]) },
    reconciler: {
      reconcileZone: vi.fn().mockResolvedValue(RESULT),
      planZone: vi.fn().mockResolvedValue(PLAN),
      listLedger: vi.fn().mockResolvedValue([]),
    },
    zctrlSetupKeys: { mint: vi.fn().mockResolvedValue(MINTED) },
    reconcileAllRunner: { reconcileAllRequested: vi.fn().mockResolvedValue(PASS) },
    state: { listManagedZones: vi.fn().mockResolvedValue(ZONES) },
  };
}

type Mocks = ReturnType<typeof makeMocks>;

function build(mocks: Mocks, ctx: PluginRequestContext, adminOrganizationId = ADMIN_ORG): NetbirdZoneAccessController {
  return new NetbirdZoneAccessController(
    mocks.jitGrant,
    mocks.reconciler,
    mocks.zctrlSetupKeys,
    mocks.reconcileAllRunner,
    mocks.state,
    ctx,
    adminOrganizationId,
  );
}

interface RouteCase {
  route: string;
  permission: string;
  call: (controller: NetbirdZoneAccessController) => Promise<unknown>;
  service: (mocks: Mocks) => ReturnType<typeof vi.fn>;
  args: unknown[];
  body: unknown;
}

const ROUTES: RouteCase[] = [
  {
    route: 'listZones',
    permission: 'read',
    call: (c) => c.listZones()({ headers: {} }),
    service: (m) => m.state.listManagedZones,
    args: [],
    body: ZONES,
  },
  {
    route: 'reconcileAllZones',
    permission: 'reconcile',
    call: (c) => c.reconcileAllZones()({ body: {}, headers: {} }),
    service: (m) => m.reconcileAllRunner.reconcileAllRequested,
    args: [],
    body: PASS,
  },
  {
    route: 'reconcileZone',
    permission: 'reconcile',
    call: (c) => c.reconcileZone()({ params: { zoneId: TENANT_ZONE }, body: {}, headers: {} }),
    service: (m) => m.reconciler.reconcileZone,
    args: [TENANT_ZONE],
    body: RESULT,
  },
  {
    route: 'planZone',
    permission: 'read',
    call: (c) => c.planZone()({ params: { zoneId: TENANT_ZONE }, headers: {} }),
    service: (m) => m.reconciler.planZone,
    args: [TENANT_ZONE],
    body: PLAN,
  },
  {
    route: 'listLedger',
    permission: 'read',
    call: (c) => c.listLedger()({ params: { zoneId: TENANT_ZONE }, headers: {} }),
    service: (m) => m.reconciler.listLedger,
    args: [TENANT_ZONE],
    body: [],
  },
  {
    route: 'mintZctrlSetupKey',
    permission: 'mint-setup-key',
    call: (c) =>
      c.mintZctrlSetupKey()({ params: { zoneId: TENANT_ZONE }, body: { bridgeId: TENANT_ZCTRL }, headers: {} }),
    service: (m) => m.zctrlSetupKeys.mint,
    args: [TENANT_ZONE, { bridgeId: TENANT_ZCTRL }],
    body: MINTED,
  },
  {
    route: 'requestGrant',
    permission: 'request-grant',
    call: (c) => c.requestGrant()({ body: { zoneId: TENANT_ZONE, ttlHours: 24 }, headers: {} }),
    service: (m) => m.jitGrant.requestGrant,
    args: [TENANT_ZONE, 24, { userId: USER, email: EMAIL }],
    body: GRANT,
  },
  {
    route: 'listGrants',
    permission: 'read',
    call: (c) => c.listGrants()({ query: {}, headers: {} }),
    service: (m) => m.jitGrant.listGrants,
    args: [undefined],
    body: [],
  },
];

describe('NetbirdZoneAccessController', () => {
  it('guards every route with the plugin operator guard, which the module provides', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, NetbirdZoneAccessController)).toEqual([PluginOperatorGuard]);
    expect(Reflect.getMetadata(MODULE_METADATA.PROVIDERS, NetbirdZoneAccessModule)).toContain(PluginOperatorGuard);
  });

  it('binds the guard and the routes to the configured admin organization', () => {
    const config: NetbirdZoneAccessConfig = {
      apiBaseUrl: 'https://netbird.example.com',
      apiToken: 'token',
      sharedGroupBridges: 'Brokkr Bridges',
      sharedGroupSupport: 'Support Agents',
      mode: 'apply',
      adminOrganizationId: ADMIN_ORG,
      routerMasquerade: true,
    };

    expect(Reflect.getMetadata(MODULE_METADATA.PROVIDERS, NetbirdZoneAccessModule)).toContain(
      NETBIRD_OPERATOR_ADMIN_ORG_PROVIDER,
    );
    expect(NETBIRD_OPERATOR_ADMIN_ORG_PROVIDER.provide).toBe(PLUGIN_OPERATOR_ADMIN_ORG);
    expect(NETBIRD_OPERATOR_ADMIN_ORG_PROVIDER.useFactory(config)).toBe(ADMIN_ORG);
  });

  it('covers every route of the contract', () => {
    const handlers = Object.getOwnPropertyNames(NetbirdZoneAccessController.prototype).filter(
      (name) => name !== 'constructor' && name !== 'authorize',
    );

    expect(ROUTES.map((route) => route.route).sort()).toEqual(handlers.sort());
  });

  describe.each(ROLES)('an %s outside the operator org', (role) => {
    it('is refused by the operator guard', () => {
      const guard = new PluginOperatorGuard(makeCtx(role, TENANT, ALL_ACTIONS), ADMIN_ORG);

      expect(() => guard.canActivate()).toThrow(ForbiddenException);
    });

    it.each(ROUTES)('gets 403 from $route, holding every netbird permission, and reaches no service', async (route) => {
      const mocks = makeMocks();

      await expect(route.call(build(mocks, makeCtx(role, TENANT, ALL_ACTIONS)))).rejects.toThrow(
        'This action is restricted to the instance operator',
      );
      expect(route.service(mocks)).not.toHaveBeenCalled();
    });
  });

  describe.each(OPERATORS)('%s', (_name, caller) => {
    it('passes the operator guard', () => {
      const guard = new PluginOperatorGuard(makeCtx('Member', caller, []), ADMIN_ORG);

      expect(guard.canActivate()).toBe(true);
    });

    it.each(ROUTES)('runs $route on a zone another organization owns, with netbird:$permission', async (route) => {
      const mocks = makeMocks();
      const ctx = makeCtx('Owner', caller, ALL_ACTIONS);

      const result = await route.call(build(mocks, ctx));

      expect(ctx.requirePermission).toHaveBeenCalledExactlyOnceWith('netbird', route.permission);
      expect(ctx.requireOperator).toHaveBeenCalledExactlyOnceWith({ adminOrganizationId: ADMIN_ORG });
      expect(ctx.requireInstanceOperator).not.toHaveBeenCalled();
      expect(route.service(mocks)).toHaveBeenCalledExactlyOnceWith(...route.args);
      expect(result).toEqual({ status: 200, body: route.body });
    });

    it.each(ROUTES)('gets 403 from $route without netbird:$permission and reaches no service', async (route) => {
      const mocks = makeMocks();

      await expect(route.call(build(mocks, makeCtx('Member', caller, [])))).rejects.toThrow(ForbiddenException);
      expect(route.service(mocks)).not.toHaveBeenCalled();
    });
  });

  describe('a member of the admin organization when no admin organization is configured', () => {
    it('is refused by the operator guard', () => {
      const guard = new PluginOperatorGuard(makeCtx('Owner', ADMIN_ORG_MEMBER, ALL_ACTIONS), '');

      expect(() => guard.canActivate()).toThrow(ForbiddenException);
    });

    it.each(ROUTES)('gets 403 from $route and reaches no service', async (route) => {
      const mocks = makeMocks();

      await expect(route.call(build(mocks, makeCtx('Owner', ADMIN_ORG_MEMBER, ALL_ACTIONS), ''))).rejects.toThrow(
        'This action is restricted to the instance operator',
      );
      expect(route.service(mocks)).not.toHaveBeenCalled();
    });
  });

  it('propagates the conflict of a reconcile of every zone that is already running', async () => {
    const mocks = makeMocks();
    mocks.reconcileAllRunner.reconcileAllRequested.mockRejectedValue(new ConflictException('already running'));
    const controller = build(mocks, makeCtx('Owner', INSTANCE_OPERATOR, ALL_ACTIONS));

    await expect(controller.reconcileAllZones()({ body: {}, headers: {} })).rejects.toThrow(ConflictException);
  });
});
