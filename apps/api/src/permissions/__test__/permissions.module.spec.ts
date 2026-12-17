import { RbacModule } from '@repo/auth/rbac';
import { describe, expect, it, vi } from 'vitest';

import { PermissionsModule } from '../permissions.module';
import { HUB_APP_PERMISSIONS, OPERATOR_APP_PERMISSIONS } from '../permissions.constants';

vi.mock('@hydrahost/plugins-config', async (importOriginal) => {
  const { withOperatorScopeFixture } = await import('../../../test/support/operator-scope-fixture');
  return withOperatorScopeFixture(await importOriginal<typeof import('@hydrahost/plugins-config')>());
});

interface RbacOptionsProvider {
  provide: unknown;
  useValue?: { permissions?: unknown[] };
}

describe('PermissionsModule', () => {
  it('feeds the full hub catalog, operator-scope plugin keys included, to the runtime RBAC config', () => {
    const imports: unknown[] = Reflect.getMetadata('imports', PermissionsModule) ?? [];
    const rbac = imports.find(
      (entry): entry is { module: unknown; providers?: RbacOptionsProvider[] } =>
        typeof entry === 'object' && entry !== null && 'module' in entry && entry.module === RbacModule,
    );
    expect(rbac).toBeDefined();
    const config = rbac?.providers?.find((provider) => provider.useValue?.permissions)?.useValue;

    expect(config?.permissions).toBe(HUB_APP_PERMISSIONS);
    expect(OPERATOR_APP_PERMISSIONS.length).toBeGreaterThan(0);
    for (const permission of OPERATOR_APP_PERMISSIONS) {
      expect(config?.permissions).toContain(permission);
    }
  });
});
