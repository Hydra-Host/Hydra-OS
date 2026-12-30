import { permissionKey, roleBelongsToCatalog, type RolePermissionSource } from '@repo/auth/rbac';
import { describe, expect, it, vi } from 'vitest';

import {
  HUB_APP_PERMISSIONS,
  MAIN_APP_PERMISSIONS,
  OPERATOR_APP_PERMISSIONS,
  roleVisibleToTenant,
} from '../permissions.constants';

vi.mock('@hydrahost/plugins-config', async (importOriginal) => {
  const { withOperatorScopeFixture } = await import('../../../test/support/operator-scope-fixture');
  return withOperatorScopeFixture(await importOriginal<typeof import('@hydrahost/plugins-config')>());
});

function roleWithKeys(...keys: string[]): RolePermissionSource {
  return {
    rolePermissions: keys.map((key) => {
      const [resource, action] = key.split(':');
      return { permission: { resource: resource ?? '', action: action ?? '' } };
    }),
  };
}

describe('roleVisibleToTenant', () => {
  it('shows mixed tenant and operator roles while hiding pure operator and unknown roles', () => {
    const mixed = roleWithKeys('device:read', 'fixture-ops:read');
    expect(roleVisibleToTenant(mixed)).toBe(true);
    expect(roleBelongsToCatalog(MAIN_APP_PERMISSIONS, mixed)).toBe(false);
    expect(roleBelongsToCatalog(HUB_APP_PERMISSIONS, mixed)).toBe(true);

    const operatorOnly = roleWithKeys('fixture-ops:read');
    expect(roleVisibleToTenant(operatorOnly)).toBe(false);

    expect(roleVisibleToTenant(roleWithKeys())).toBe(true);

    const unknown = roleWithKeys('not-a-catalog:key');
    expect(roleVisibleToTenant(unknown)).toBe(false);
  });

  it('keeps operator-scope plugin keys out of MAIN_APP_PERMISSIONS', () => {
    expect(OPERATOR_APP_PERMISSIONS.length).toBeGreaterThan(0);
    const mainKeys = MAIN_APP_PERMISSIONS.map((p) => permissionKey(p.resource, p.action));
    for (const permission of OPERATOR_APP_PERMISSIONS) {
      expect(permission.scope).toBe('operator');
      expect(mainKeys).not.toContain(permissionKey(permission.resource, permission.action));
    }
  });

  it('keeps core operator-scope keys in MAIN', () => {
    const coreOperator = MAIN_APP_PERMISSIONS.filter((p) => p.scope === 'operator').map((p) =>
      permissionKey(p.resource, p.action),
    );
    expect(coreOperator.sort()).toEqual([
      'admin.organizations:read',
      'admin.servers:create',
      'admin.servers:maintenance',
      'admin.servers:read',
      'admin.zones:maintenance',
      'admin.zones:read',
      'bulk-upsert:write',
      'device-model:create',
      'device-model:delete',
      'device-model:update',
      'manufacturer:create',
      'manufacturer:delete',
      'manufacturer:update',
      'plugin-config:write',
      'plugin-grants:write',
      'zctrl-egress:read',
    ]);
  });

  it('partitions HUB into MAIN and OPERATOR without gaps or duplicates', () => {
    const hubKeys = HUB_APP_PERMISSIONS.map((p) => permissionKey(p.resource, p.action));
    const partKeys = [...MAIN_APP_PERMISSIONS, ...OPERATOR_APP_PERMISSIONS].map((p) =>
      permissionKey(p.resource, p.action),
    );
    expect(new Set(hubKeys).size).toBe(hubKeys.length);
    expect(new Set(partKeys)).toEqual(new Set(hubKeys));
    expect(partKeys.length).toBe(hubKeys.length);
  });
});
