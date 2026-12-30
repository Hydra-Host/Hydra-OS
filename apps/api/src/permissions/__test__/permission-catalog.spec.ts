import { collectPluginRoleGrants, mergePluginPermissions, type PluginPermissionSource } from '@hydrahost/plugin-sdk';
import pluginsConfig from '@hydrahost/plugins-config';
import {
  MAIN_APP_PERMISSIONS as CORE_APP_PERMISSIONS,
  isOwnerCapable,
  operatorScopeKeys,
  tenantScopeCatalog,
  type PermissionDefinition,
} from '@repo/auth/rbac';
import { describe, expect, it, vi } from 'vitest';
import {
  buildSystemRoles,
  HUB_APP_PERMISSIONS,
  MAIN_APP_PERMISSIONS,
  MAIN_APP_SYSTEM_ROLES,
  OPERATOR_APP_PERMISSIONS,
} from '../permissions.constants';

const key = (resource: string, action: string) => `${resource}:${action}`;
const catalogKeys = new Set(HUB_APP_PERMISSIONS.map((p) => key(p.resource, p.action)));
const tenantCatalogKeys = new Set(tenantScopeCatalog(HUB_APP_PERMISSIONS).map((p) => key(p.resource, p.action)));
const memberPerms = new Set(MAIN_APP_SYSTEM_ROLES.find((r) => r.slug === 'member')!.permissions);
const adminPerms = new Set(MAIN_APP_SYSTEM_ROLES.find((r) => r.slug === 'admin')!.permissions);
const ownerPerms = new Set(MAIN_APP_SYSTEM_ROLES.find((r) => r.slug === 'owner')!.permissions);

const SENSITIVE = ['device-secret:access', 'zone:register', 'cloud-init-template:update'];

describe('permission catalog', () => {
  it.each(SENSITIVE)('%s exists and is not a "read" action', (k) => {
    expect(catalogKeys.has(k)).toBe(true);
    expect(k.endsWith(':read')).toBe(false);
  });

  it.each(SENSITIVE)('the Member role does not grant %s', (k) => {
    expect(memberPerms.has(k)).toBe(false);
  });

  it('every Member permission is a read or an explicit non-read grant (no accidental writes)', () => {
    const allowedNonRead = new Set([
      'api-key:create',
      'deployment:create',
      'deployment:update',
      'deployment:delete',
      'deployment-project:create',
      'deployment-project:update',
      'deployment-project:delete',
      'lifecycle-request:create',
      'ssh-key:create',
      'ssh-key:delete',
      'inventory:create',
      'device:power-control',
      'ipam:create',
      'dcim:create',
      'network:create',
      'tag:create',
      'zone:create',
      'reservation-invite:create',
      'reservation-invite:update',
      'reservation-invite:delete',
    ]);
    for (const k of memberPerms) {
      expect(k.endsWith(':read') || allowedNonRead.has(k)).toBe(true);
    }
  });

  it('has no duplicate resource:action entries', () => {
    expect(catalogKeys.size).toBe(HUB_APP_PERMISSIONS.length);
  });

  it('keeps operator-scope plugin keys out of MAIN_APP_PERMISSIONS', () => {
    expect(OPERATOR_APP_PERMISSIONS.length > 0).toBe(operatorHubInstalled);
    const mainKeys = new Set(MAIN_APP_PERMISSIONS.map((p) => key(p.resource, p.action)));
    for (const permission of OPERATOR_APP_PERMISSIONS) {
      expect(permission.scope).toBe('operator');
      expect(mainKeys.has(key(permission.resource, permission.action))).toBe(false);
    }
  });

  it('reserves owner management for the full-catalog Owner system role', () => {
    expect(ownerPerms.has('organization:manage-owners')).toBe(true);
    expect(ownerPerms).toEqual(tenantCatalogKeys);
    for (const k of operatorScopeKeys(HUB_APP_PERMISSIONS)) {
      expect(ownerPerms.has(k)).toBe(false);
    }
    expect(adminPerms.has('organization:manage-owners')).toBe(false);
    expect(adminPerms).not.toEqual(tenantCatalogKeys);
  });

  it('withholds exactly the owner-only keys from Admin', () => {
    const withheld = [...ownerPerms].filter((k) => !adminPerms.has(k)).sort();
    expect(withheld).toEqual([
      'organization:delete',
      'organization:manage-identity-provider',
      'organization:manage-owners',
    ]);
  });

  it('grants organization:manage-identity-provider to the Owner system role and to no other', () => {
    const holders = MAIN_APP_SYSTEM_ROLES.filter((role) =>
      role.permissions.includes('organization:manage-identity-provider'),
    ).map((role) => role.slug);
    expect(holders).toEqual(['owner']);
  });

  it('grants non-operator plugin :read keys to Member and withholds their other actions (operator-scope keys are held by no system role)', () => {
    const coreKeys = new Set(CORE_APP_PERMISSIONS.map((p) => key(p.resource, p.action)));
    for (const permission of HUB_APP_PERMISSIONS) {
      const k = key(permission.resource, permission.action);
      if (coreKeys.has(k)) continue;
      if (permission.scope === 'operator') {
        for (const role of MAIN_APP_SYSTEM_ROLES) {
          expect(role.permissions, role.slug).not.toContain(k);
        }
        continue;
      }
      expect(ownerPerms.has(k)).toBe(true);
      expect(adminPerms.has(k)).toBe(true);
      expect(memberPerms.has(k)).toBe(permission.action === 'read');
    }
  });

  it('marks exactly the cross-tenant keys, the instance-wide catalog writes and the cross-organization bulk upsert of the core catalog as operator-scope', () => {
    const operatorScopeKeys = CORE_APP_PERMISSIONS.filter((p) => p.scope === 'operator').map((p) =>
      key(p.resource, p.action),
    );
    expect(operatorScopeKeys.sort()).toEqual([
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

  it.each([
    'manufacturer:create',
    'manufacturer:update',
    'manufacturer:delete',
    'device-model:create',
    'device-model:update',
    'device-model:delete',
  ])('keeps %s out of the tenant catalog and every system role, and classifies it mutating', (k) => {
    expect(catalogKeys.has(k)).toBe(true);
    expect(tenantCatalogKeys.has(k)).toBe(false);
    expect(auditOf(k)).toBe('mutating');
    for (const role of MAIN_APP_SYSTEM_ROLES) {
      expect(role.permissions, role.slug).not.toContain(k);
    }
  });

  it.each([
    ['admin.servers:maintenance', 'mutating'],
    ['admin.zones:maintenance', 'mutating'],
    ['admin.zones:read', 'read-only'],
  ])('owns the maintenance window key %s in the core catalog as operator-scope, classified %s', (k, audit) => {
    expect(coreKeySet.has(k)).toBe(true);
    expect(tenantCatalogKeys.has(k)).toBe(false);
    expect(auditOf(k)).toBe(audit);
    for (const role of MAIN_APP_SYSTEM_ROLES) {
      expect(role.permissions, role.slug).not.toContain(k);
    }
  });

  it.each([
    ['admin.ssh-keys:read', 'read-only'],
    ['admin.ssh-keys:create', 'mutating'],
    ['admin.zones:update', 'mutating'],
  ])('leaves %s to the hydra-infra plugin, classified %s, and out of the core catalog', (k, audit) => {
    expect(coreKeySet.has(k)).toBe(false);
    const hydraInfraInstalled = pluginsConfig.some((entry) => entry.plugin.id === 'hydra-infra');
    if (hydraInfraInstalled) {
      expect(catalogKeys.has(k)).toBe(true);
      expect(tenantCatalogKeys.has(k)).toBe(false);
      expect(auditOf(k)).toBe(audit);
    }
  });

  it.each([
    'admin.servers:update',
    'admin.servers:update-listing',
    'admin.servers:decommission',
    'admin.servers:create-document',
    'admin.servers:delete-document',
    'admin.servers:health-check',
    'admin.servers:device-tokens',
  ])('leaves %s to the hydra-infra plugin and out of the core catalog', (k) => {
    expect(coreKeySet.has(k)).toBe(false);
    const hydraInfraInstalled = pluginsConfig.some((entry) => entry.plugin.id === 'hydra-infra');
    if (hydraInfraInstalled) {
      expect(catalogKeys.has(k)).toBe(true);
      expect(tenantCatalogKeys.has(k)).toBe(false);
    }
  });

  it.each(['manufacturer:read', 'device-model:read'])(
    'keeps %s tenant-scope for every system role that reads the catalog',
    (k) => {
      expect(tenantCatalogKeys.has(k)).toBe(true);
      expect(auditOf(k)).toBe('read-only');
      for (const slug of ['owner', 'admin', 'operator', 'member', 'reader']) {
        expect(roleKeys(slug).has(k), slug).toBe(true);
      }
    },
  );

  it('gives no system role an operator-scope key', () => {
    const operatorKeys = operatorScopeKeys(HUB_APP_PERMISSIONS);
    for (const role of MAIN_APP_SYSTEM_ROLES) {
      expect(role.permissions.filter((k) => operatorKeys.has(k))).toEqual([]);
    }
  });
});

const roleKeys = (slug: string) => new Set(MAIN_APP_SYSTEM_ROLES.find((r) => r.slug === slug)?.permissions ?? []);
const readerPerms = roleKeys('reader');
const operatorPerms = roleKeys('operator');
const billingPerms = roleKeys('billing');
const auditOf = (k: string) => HUB_APP_PERMISSIONS.find((p) => key(p.resource, p.action) === k)?.audit;

const pluginGrants = collectPluginRoleGrants(pluginsConfig);
const commerceInstalled = pluginsConfig.some((entry) => entry.plugin.id === 'commerce');
const operatorHubInstalled = pluginsConfig.some((entry) => entry.plugin.id === 'operator-hub');
const operatorGranted = pluginGrants.get('operator') ?? [];
const EXPECTED_PLUGIN_GRANTS: Record<string, string[]> = {
  operator: [
    'nomad:inspect',
    'nomad:run',
    'nomad:manage',
    'netbird:reconcile',
    'netbird:mint-setup-key',
    'netbird:request-grant',
    'netris:manage-mappings',
    'rediscloud:reconcile',
    'rediscloud:reveal-credential',
    'rediscloud:status',
    'rediscloud:list-zones',
    'rediscloud:provision',
    'rediscloud:cancel',
  ],
  ...(commerceInstalled ? { billing: ['billing:read', 'billing:update'] } : {}),
};
const ADMIN_ONLY_PLUGIN_KEYS: string[] = [];
const coreKeySet = new Set(CORE_APP_PERMISSIONS.map((p) => key(p.resource, p.action)));
const pluginNonReadKeys = tenantScopeCatalog(HUB_APP_PERMISSIONS)
  .map((p) => key(p.resource, p.action))
  .filter((k) => !coreKeySet.has(k) && !k.endsWith(':read'));

describe('system roles', () => {
  it('defines Owner, Admin, Operator, Member and Reader, and Billing with commerce, with unique slugs', () => {
    const slugs = MAIN_APP_SYSTEM_ROLES.map((r) => r.slug);
    expect(slugs).toEqual(['owner', 'admin', 'operator', 'member', 'reader', ...(commerceInstalled ? ['billing'] : [])]);
    expect(new Set(slugs).size).toBe(slugs.length);
  });

  it('only grants keys that exist in the catalog and never grants one twice', () => {
    for (const role of MAIN_APP_SYSTEM_ROLES) {
      expect(role.permissions.filter((k) => !catalogKeys.has(k))).toEqual([]);
      expect(new Set(role.permissions).size).toBe(role.permissions.length);
    }
  });

  it('gives Admin every key that Operator, Member, Reader and Billing hold', () => {
    for (const perms of [operatorPerms, memberPerms, readerPerms, billingPerms]) {
      for (const k of perms) expect(adminPerms.has(k)).toBe(true);
    }
  });

  it('grants exactly the expected plugin keys to each role', () => {
    const declared = Object.fromEntries(
      [...pluginGrants].filter(([, keys]) => keys.length > 0).map(([slug, keys]) => [slug, [...keys].sort()]),
    );
    const expected = Object.fromEntries(
      Object.entries(EXPECTED_PLUGIN_GRANTS).map(([slug, keys]) => [slug, [...keys].sort()]),
    );
    expect(declared).toEqual(expected);
  });

  it('grants every non-read tenant-scope plugin key to a role unless it is deliberately admin-only', () => {
    const granted = new Set([...pluginGrants.values()].flat());
    expect(pluginNonReadKeys.filter((k) => !granted.has(k) && !ADMIN_ONLY_PLUGIN_KEYS.includes(k))).toEqual([]);
  });

  it('gives Operator every plugin key granted to it, and no other role holds a non-read one', () => {
    expect(operatorGranted.length).toBeGreaterThan(0);
    for (const k of operatorGranted) {
      expect(operatorPerms.has(k), k).toBe(true);
      expect(adminPerms.has(k), k).toBe(true);
      const grantedElsewhere = (slug: string) => (pluginGrants.get(slug) ?? []).includes(k);
      expect(readerPerms.has(k), k).toBe(grantedElsewhere('reader'));
      expect(billingPerms.has(k), k).toBe(grantedElsewhere('billing'));
      expect(memberPerms.has(k), k).toBe(k.endsWith(':read') || grantedElsewhere('member'));
    }
  });

  describe('service users', () => {
    it('gives service-user:manage to Owner and Admin only', () => {
      expect(ownerPerms.has('service-user:manage')).toBe(true);
      expect(adminPerms.has('service-user:manage')).toBe(true);
      for (const perms of [operatorPerms, memberPerms, readerPerms, billingPerms]) {
        expect(perms.has('service-user:manage')).toBe(false);
      }
    });

    it('gives service-user:read to the roles that derive every read, and not to Reader or Billing', () => {
      for (const perms of [ownerPerms, adminPerms, operatorPerms, memberPerms]) {
        expect(perms.has('service-user:read')).toBe(true);
      }
      expect(readerPerms.has('service-user:read')).toBe(false);
      expect(billingPerms.has('service-user:read')).toBe(false);
    });

    it('classifies service-user:manage as mutating and service-user:read as read-only', () => {
      expect(auditOf('service-user:manage')).toBe('mutating');
      expect(auditOf('service-user:read')).toBe('read-only');
    });
  });

  it('classifies the credential, token and setup-key permissions as mutating so disclosures are logged', () => {
    for (const k of ['rediscloud:reveal-credential', 'netbird:mint-setup-key', 'device-secret:access']) {
      expect(auditOf(k)).toBe('mutating');
    }
  });

  describe('Operator', () => {
    it('holds everything Member holds plus the operator permissions', () => {
      for (const k of memberPerms) expect(operatorPerms.has(k)).toBe(true);
      for (const k of [
        'device-secret:access',
        'zone:register',
        'device:update',
        'device:health-check',
        'device-agent:revoke',
        'job-log:access',
      ]) {
        expect(operatorPerms.has(k)).toBe(true);
      }
    });

    it('device-agent:revoke is mutating and is not granted to a Member', () => {
      expect(auditOf('device-agent:revoke')).toBe('mutating');
      expect(memberPerms.has('device-agent:revoke')).toBe(false);
    });

    it.each([
      'organization:update',
      'organization:delete',
      'organization:manage-owners',
      'organization:configure-sso',
      'organization:manage-identity-provider',
      'member:delete',
      'member:change-role',
      'invitation:create',
      'api-key:update',
      'api-key:delete',
      'webhook:create',
      'webhook:update',
      'zone:delete',
      'dcim:delete',
      'ipam:delete',
      'network:delete',
      'billing:update',
      'service-user:manage',
    ])('does not hold %s', (k) => {
      expect(operatorPerms.has(k)).toBe(false);
    });
  });

  describe('Reader', () => {
    it('holds only read-only permissions', () => {
      for (const k of readerPerms) expect(auditOf(k)).toBe('read-only');
    });

    it.each([
      'api-key:read',
      'webhook:read',
      'invitation:read',
      'service-user:read',
      'billing:read',
      'device-secret:access',
      'event-log:access',
      'job-log:access',
    ])('does not hold %s', (k) => {
      expect(readerPerms.has(k)).toBe(false);
    });

    it('can see devices, deployments, zones and records', () => {
      for (const k of ['device:read', 'deployment:read', 'zone:read', 'dcim:read', 'ipam:read', 'network:read']) {
        expect(readerPerms.has(k)).toBe(true);
      }
    });
  });

  describe.skipIf(!commerceInstalled)('Billing', () => {
    it('manages billing and sees deployments and members, and nothing on devices or zones', () => {
      for (const k of ['billing:read', 'billing:update', 'organization:read', 'member:read', 'deployment:read']) {
        expect(billingPerms.has(k)).toBe(true);
      }
      for (const k of ['device:read', 'zone:read', 'dcim:read', 'ipam:read', 'device-secret:access']) {
        expect(billingPerms.has(k)).toBe(false);
      }
    });
  });
});

describe('buildSystemRoles', () => {
  const plugin = (roleGrants: Record<string, string[]>): PluginPermissionSource => ({
    plugin: {
      id: 'synthetic',
      permissions: [
        { resource: 'synthetic', action: 'read', description: 'View', audit: 'read-only' },
        { resource: 'synthetic', action: 'run', description: 'Run', audit: 'mutating' },
      ],
      roleGrants,
    },
  });
  const slugsOf = (plugins: PluginPermissionSource[]) => buildSystemRoles(plugins).map((r) => r.slug);
  const keysOf = (plugins: PluginPermissionSource[], slug: string) =>
    new Set(buildSystemRoles(plugins).find((r) => r.slug === slug)?.permissions);

  it('has no Billing role when no plugin grants to it', () => {
    expect(slugsOf([])).toEqual(['owner', 'admin', 'operator', 'member', 'reader']);
    expect(slugsOf([plugin({ operator: ['synthetic:run'] })])).toEqual([
      'owner',
      'admin',
      'operator',
      'member',
      'reader',
    ]);
  });

  it('adds Billing with its core keys and the granted plugin keys when a plugin grants to it', () => {
    const roles = buildSystemRoles([plugin({ billing: ['synthetic:run'] })]);
    const billing = roles.find((r) => r.slug === 'billing');
    expect(billing?.permissions).toEqual([
      'organization:read',
      'member:read',
      'deployment:read',
      'deployment-project:read',
      'synthetic:run',
    ]);
  });

  it('rejects a grant to a role that does not exist or is not grantable', () => {
    for (const slug of ['auditor', 'owner', 'admin']) {
      expect(() => buildSystemRoles([plugin({ [slug]: ['synthetic:run'] })])).toThrow(
        `A plugin grants permissions to role "${slug}", which is not a grantable system role`,
      );
    }
  });

  it('ignores an empty grant list for an unknown role', () => {
    expect(() => buildSystemRoles([plugin({ auditor: [] })])).not.toThrow();
  });

  it('gives Operator a plugin key granted to it and Member only a plugin read', () => {
    const plugins = [plugin({ operator: ['synthetic:run'] })];
    expect(keysOf(plugins, 'operator').has('synthetic:run')).toBe(true);
    expect(keysOf(plugins, 'member').has('synthetic:run')).toBe(false);
    expect(keysOf(plugins, 'member').has('synthetic:read')).toBe(true);
    expect(keysOf(plugins, 'reader').has('synthetic:read')).toBe(false);
  });

  it('gives a key granted to Member to Operator too, and not to Reader', () => {
    const plugins = [plugin({ member: ['synthetic:run'] })];
    expect(keysOf(plugins, 'member').has('synthetic:run')).toBe(true);
    expect(keysOf(plugins, 'operator').has('synthetic:run')).toBe(true);
    expect(keysOf(plugins, 'reader').has('synthetic:run')).toBe(false);
  });

  it('gives a key granted to Reader to Reader only', () => {
    const plugins = [plugin({ reader: ['synthetic:run'] })];
    expect(keysOf(plugins, 'reader').has('synthetic:run')).toBe(true);
    expect(keysOf(plugins, 'member').has('synthetic:run')).toBe(false);
    expect(keysOf(plugins, 'operator').has('synthetic:run')).toBe(false);
  });

  it('marks Owner and Admin as not grantable and the others as grantable', () => {
    const grantable = Object.fromEntries(
      buildSystemRoles([plugin({ billing: ['synthetic:run'] })]).map((r) => [r.slug, r.pluginGrantable]),
    );
    expect(grantable).toEqual({
      owner: false,
      admin: false,
      operator: true,
      member: true,
      reader: true,
      billing: true,
    });
  });

  const scopeProbe: PluginPermissionSource = {
    plugin: {
      id: 'scope-probe',
      permissions: [
        { resource: 'scope-probe', action: 'read', description: 'Read', audit: 'read-only', scope: 'operator' },
        { resource: 'scope-probe', action: 'list', description: 'List', audit: 'read-only' },
      ],
    },
  };

  it('gives no system role an operator-scope key', () => {
    for (const role of buildSystemRoles([scopeProbe])) {
      expect(role.permissions, role.slug).not.toContain('scope-probe:read');
    }
  });

  it('still gives Owner every tenant key', () => {
    const owner = buildSystemRoles([scopeProbe]).find((r) => r.slug === 'owner');
    const mergedCatalog = mergePluginPermissions(CORE_APP_PERMISSIONS, [scopeProbe]);

    expect(owner?.permissions).toContain('scope-probe:list');
    expect(isOwnerCapable(mergedCatalog, owner?.permissions ?? [])).toBe(true);
  });

  it('refuses a system role key that the core catalog marks operator-scope', async () => {
    vi.resetModules();
    vi.doMock('@repo/auth/rbac', async (importOriginal) => {
      const original = await importOriginal<typeof import('@repo/auth/rbac')>();
      return {
        ...original,
        MAIN_APP_PERMISSIONS: original.MAIN_APP_PERMISSIONS.map(
          (permission): PermissionDefinition =>
            key(permission.resource, permission.action) === 'organization:delete'
              ? { ...permission, scope: 'operator' }
              : permission,
        ),
      };
    });

    try {
      await expect(import('../permissions.constants')).rejects.toThrow(
        'System role permission "organization:delete" is not in the tenant-scope catalog (undefined or operator-scope)',
      );
    } finally {
      vi.doUnmock('@repo/auth/rbac');
      vi.resetModules();
    }
  });
});

describe('the catalog of a hub that has a plugin off', () => {
  const off = pluginsConfig.filter((entry) => !entry.enabled && (entry.plugin.permissions ?? []).length > 0);

  it('has a plugin off that declares keys', () => {
    expect(off.map((entry) => entry.plugin.id)).toContain('nomad');
  });

  it('holds each key of each plugin off', () => {
    for (const entry of off) {
      for (const permission of entry.plugin.permissions ?? []) {
        expect(catalogKeys.has(key(permission.resource, permission.action)), entry.plugin.id).toBe(true);
      }
    }
  });

  it('gives each system role the same keys when a plugin off turns on', () => {
    const allOn = pluginsConfig.map((entry) => ({ ...entry, enabled: true }));
    expect(buildSystemRoles(allOn)).toEqual(MAIN_APP_SYSTEM_ROLES);
    expect(mergePluginPermissions(CORE_APP_PERMISSIONS, allOn)).toEqual(HUB_APP_PERMISSIONS);
  });

  it('drops the keys and the role grants of a plugin off whose manifest did not load, a known gap', () => {
    const stubbed: PluginPermissionSource[] = pluginsConfig.map((entry) =>
      entry.plugin.id === 'nomad' ? { plugin: { id: entry.plugin.id } } : entry,
    );
    const nomadKeys = off
      .filter((entry) => entry.plugin.id === 'nomad')
      .flatMap((entry) => (entry.plugin.permissions ?? []).map((p) => key(p.resource, p.action)));
    const stubbedCatalog = new Set(
      mergePluginPermissions(CORE_APP_PERMISSIONS, stubbed).map((p) => key(p.resource, p.action)),
    );
    const grantedKeys = (roles: { permissions: string[] }[]) =>
      roles.flatMap((role) => role.permissions).filter((k) => nomadKeys.includes(k));

    expect(nomadKeys.length).toBeGreaterThan(0);
    for (const k of nomadKeys) expect(stubbedCatalog.has(k), k).toBe(false);
    expect(grantedKeys(MAIN_APP_SYSTEM_ROLES).length).toBeGreaterThan(0);
    expect(grantedKeys(buildSystemRoles(stubbed))).toEqual([]);
  });
});
