// Proves every mapping route checks its permission and the operator audience before it reaches the service,
// and that the module provides the guard the controller names (an unresolvable guard is skipped).
import { PLUGIN_OPERATOR_ADMIN_ORG, PluginOperatorGuard } from '@hydrahost/plugin-sdk/nest';
import { createTestRequestContext } from '@hydrahost/plugin-sdk/testing';
import { ForbiddenException } from '@nestjs/common';
import { GUARDS_METADATA, MODULE_METADATA } from '@nestjs/common/constants';
import { describe, expect, it, vi } from 'vitest';

import { contractFragment } from '../../contract';
import { netrisManifest } from '../../plugin';
import { NetrisMappingController } from '../netris-mapping.controller';
import { NetrisModule } from '../netris.module';

const ADMIN_ORG = '77777777-7777-4777-8777-777777777777';

const ZONE = '33333333-3333-4333-8333-333333333333';
const SITE = { zoneId: ZONE, netrisSiteId: 61, netrisSiteName: 'site-a' };
const TEMPLATE = { zoneId: ZONE, networkType: 'roce' as const, netrisTemplateId: 7, netrisTemplateName: 'legacy-template' };
const LIST = { zones: [] };

function makeMappings() {
  return {
    listZoneMappings: vi.fn().mockResolvedValue(LIST),
    setZoneSite: vi.fn().mockResolvedValue(SITE),
    deleteZoneSite: vi.fn().mockResolvedValue(undefined),
    setZoneServerClusterTemplate: vi.fn().mockResolvedValue(TEMPLATE),
    deleteZoneServerClusterTemplate: vi.fn().mockResolvedValue(undefined),
  };
}

type Mappings = ReturnType<typeof makeMappings>;

interface RouteCase {
  route: keyof Mappings;
  permission: string;
  call: (controller: NetrisMappingController) => Promise<unknown>;
  args: unknown[];
  response: unknown;
}

const params = { zoneId: ZONE };
const templateParams = { zoneId: ZONE, networkType: 'roce' as const };

const ROUTES: RouteCase[] = [
  {
    route: 'listZoneMappings',
    permission: 'read',
    call: (c) => c.listZoneMappings()({ headers: {} }),
    args: [],
    response: { status: 200, body: LIST },
  },
  {
    route: 'setZoneSite',
    permission: 'manage-mappings',
    call: (c) => c.setZoneSite()({ headers: {}, params, body: { netrisSiteId: 61 } }),
    args: [ZONE, 61],
    response: { status: 200, body: SITE },
  },
  {
    route: 'deleteZoneSite',
    permission: 'manage-mappings',
    call: (c) => c.deleteZoneSite()({ headers: {}, params }),
    args: [ZONE],
    response: { status: 204, body: undefined },
  },
  {
    route: 'setZoneServerClusterTemplate',
    permission: 'manage-mappings',
    call: (c) => c.setZoneServerClusterTemplate()({ headers: {}, params: templateParams, body: { netrisTemplateId: 7 } }),
    args: [ZONE, 'roce', 7],
    response: { status: 200, body: TEMPLATE },
  },
  {
    route: 'deleteZoneServerClusterTemplate',
    permission: 'manage-mappings',
    call: (c) => c.deleteZoneServerClusterTemplate()({ headers: {}, params: templateParams }),
    args: [ZONE, 'roce'],
    response: { status: 204, body: undefined },
  },
];

function makeController(deny?: 'permission' | 'operator') {
  const mappings = makeMappings();
  const forbid = () => {
    throw new ForbiddenException();
  };
  const ctx = createTestRequestContext({
    requirePermission: vi.fn(deny === 'permission' ? forbid : () => undefined),
    requireOperator: vi.fn(deny === 'operator' ? forbid : () => undefined),
  });
  const controller: NetrisMappingController = Reflect.construct(NetrisMappingController, [mappings, ctx, ADMIN_ORG]);
  return { controller, mappings, ctx };
}

describe('NetrisMappingController', () => {
  it.each(ROUTES)('$route requires netris:$permission and the operator audience', async (route) => {
    const { controller, mappings, ctx } = makeController();

    await expect(route.call(controller)).resolves.toEqual(route.response);

    expect(ctx.requirePermission).toHaveBeenCalledWith('netris', route.permission);
    expect(ctx.requireOperator).toHaveBeenCalledWith({ adminOrganizationId: ADMIN_ORG });
    expect(mappings[route.route]).toHaveBeenCalledWith(...route.args);
  });

  it.each(ROUTES)('$route never reaches the service when a check fails', async (route) => {
    for (const deny of ['permission', 'operator'] satisfies Array<'permission' | 'operator'>) {
      const { controller, mappings } = makeController(deny);

      await expect(route.call(controller)).rejects.toBeInstanceOf(ForbiddenException);
      expect(mappings[route.route]).not.toHaveBeenCalled();
    }
  });

  it('is guarded by PluginOperatorGuard, which the module provides with the admin org', () => {
    const providers: unknown[] = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, NetrisModule) ?? [];

    expect(Reflect.getMetadata(GUARDS_METADATA, NetrisMappingController)).toEqual([PluginOperatorGuard]);
    expect(providers).toContain(PluginOperatorGuard);
    expect(providers).toContainEqual(expect.objectContaining({ provide: PLUGIN_OPERATOR_ADMIN_ORG }));
  });

  it('has a handler for every contract route and a permission for every action', () => {
    const handlers = Object.getOwnPropertyNames(NetrisMappingController.prototype);
    for (const key of Object.keys(contractFragment)) {
      expect(handlers).toContain(key.replace(/^netris/, '').replace(/^./, (c) => c.toLowerCase()));
    }
    expect(netrisManifest.permissions?.map((p) => `${p.resource}:${p.action}`)).toEqual([
      'netris:read',
      'netris:manage-mappings',
    ]);
  });
});
