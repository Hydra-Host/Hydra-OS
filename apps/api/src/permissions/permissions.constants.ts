import { collectPluginRoleGrants, mergePluginPermissions, type PluginPermissionSource } from '@hydrahost/plugin-sdk';
import pluginsConfig from '@hydrahost/plugins-config';
import {
  MAIN_APP_PERMISSIONS as CORE_APP_PERMISSIONS,
  type PermissionDefinition,
  permissionKey,
  roleBelongsToCatalog,
  rolePermissionKeys,
  type RolePermissionSource,
  tenantScopeCatalog,
} from '@repo/auth/rbac';

export interface SystemRoleDefinition {
  slug: string;
  name: string;
  description: string;
  permissions: string[];
  pluginGrantable: boolean;
}

const CORE_PERMISSION_KEYS = new Set(
  CORE_APP_PERMISSIONS.map((permission) => permissionKey(permission.resource, permission.action)),
);

const MERGED_APP_PERMISSIONS = mergePluginPermissions(CORE_APP_PERMISSIONS, pluginsConfig);

function isOperatorPluginPermission(permission: PermissionDefinition): boolean {
  return (
    permission.scope === 'operator' && !CORE_PERMISSION_KEYS.has(permissionKey(permission.resource, permission.action))
  );
}

/** Full hub RBAC catalog; used for seeding and audience resolution. */
export const HUB_APP_PERMISSIONS: PermissionDefinition[] = MERGED_APP_PERMISSIONS;

/** Core plus tenant-scope plugin keys; operator-scope plugin keys stay out at merge. */
export const MAIN_APP_PERMISSIONS: PermissionDefinition[] = MERGED_APP_PERMISSIONS.filter(
  (permission) => !isOperatorPluginPermission(permission),
);

/** Operator-scope plugin keys kept out of MAIN so tenant projections need no post-filter. */
export const OPERATOR_APP_PERMISSIONS: PermissionDefinition[] =
  MERGED_APP_PERMISSIONS.filter(isOperatorPluginPermission);

const TENANT_PERMISSION_KEY_SET = new Set(
  tenantScopeCatalog(HUB_APP_PERMISSIONS).map((permission) => permissionKey(permission.resource, permission.action)),
);

/** Tenant-visible assigned roles: known to the hub catalog and holding at least one tenant-scope key (pure operator roles stay hidden). */
export function roleVisibleToTenant(role: RolePermissionSource): boolean {
  if (!roleBelongsToCatalog(HUB_APP_PERMISSIONS, role)) return false;
  const keys = rolePermissionKeys(role);
  if (keys.length === 0) return true;
  return keys.some((key) => TENANT_PERMISSION_KEY_SET.has(key));
}

export function buildSystemRoles(plugins: readonly PluginPermissionSource[]): SystemRoleDefinition[] {
  const allKeys = tenantScopeCatalog(mergePluginPermissions(CORE_APP_PERMISSIONS, plugins)).map((p) =>
    permissionKey(p.resource, p.action),
  );
  const allKeySet = new Set(allKeys);
  const grants = collectPluginRoleGrants(plugins);

  function known(...keys: string[]): string[] {
    for (const key of keys) {
      if (!allKeySet.has(key)) {
        throw new Error(
          `System role permission "${key}" is not in the tenant-scope catalog (undefined or operator-scope)`,
        );
      }
    }
    return keys;
  }

  const allWithAction = (action: string): string[] => allKeys.filter((k) => k.endsWith(`:${action}`));
  const unique = (keys: string[]): string[] => [...new Set(keys)];
  const pluginGrants = (slug: string): string[] => [...(grants.get(slug) ?? [])];

  const ownerOnly = known('organization:delete', 'organization:manage-owners', 'organization:manage-identity-provider');

  const memberKeys = known(
    // Pre-RBAC parity: removing a key here is a Member-facing regression — do not trim without an explicit product decision.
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
  );

  const readerKeys = known(
    'organization:read',
    'member:read',
    'device:read',
    'deployment:read',
    'deployment-project:read',
    'lifecycle-request:read',
    'zone:read',
    'inventory:read',
    'ssh-key:read',
    'dcim:read',
    'ipam:read',
    'network:read',
    'cloud-init-template:read',
    'device-model:read',
    'manufacturer:read',
    'tag:read',
    'reservation-invite:read',
    'job:read',
  );

  const operatorKeys = known(
    'device:update',
    'device:health-check',
    'device-secret:access',
    'device-agent:revoke',
    'device-token:access',
    'job-log:access',
    'event-log:access',
    'zone:register',
    'zone:update',
    'dcim:update',
    'ipam:update',
    'network:update',
    'tag:update',
  );

  const billingKeys = known('organization:read', 'member:read', 'deployment:read', 'deployment-project:read');

  const roles: SystemRoleDefinition[] = [
    {
      slug: 'owner',
      name: 'Owner',
      description: 'Full control over the organization',
      permissions: allKeys,
      pluginGrantable: false,
    },
    {
      slug: 'admin',
      name: 'Admin',
      description: 'Full administrative control except deleting the organization',
      permissions: allKeys.filter((k) => !ownerOnly.includes(k)),
      pluginGrantable: false,
    },
    {
      slug: 'operator',
      name: 'Operator',
      description: 'Run the platform: reveal credentials, manage zones and networking, dispatch jobs, and provision',
      permissions: unique([
        ...allWithAction('read'),
        ...memberKeys,
        ...operatorKeys,
        ...pluginGrants('member'),
        ...pluginGrants('operator'),
      ]),
      pluginGrantable: true,
    },
    {
      slug: 'member',
      name: 'Member',
      description: 'Operational access: provision, deploy, and manage infrastructure records',
      permissions: unique([...allWithAction('read'), ...memberKeys, ...pluginGrants('member')]),
      pluginGrantable: true,
    },
    {
      slug: 'reader',
      name: 'Reader',
      description: 'Read-only access to infrastructure, deployments, and records',
      permissions: unique([...readerKeys, ...pluginGrants('reader')]),
      pluginGrantable: true,
    },
    ...(pluginGrants('billing').length === 0
      ? []
      : [
          {
            slug: 'billing',
            name: 'Billing',
            description: 'Manage the billing account and view deployments and members',
            permissions: unique([...billingKeys, ...pluginGrants('billing')]),
            pluginGrantable: true,
          },
        ]),
  ];

  const grantable = new Set(roles.filter((role) => role.pluginGrantable).map((role) => role.slug));
  for (const [slug, keys] of grants) {
    if (keys.length > 0 && !grantable.has(slug)) {
      throw new Error(`A plugin grants permissions to role "${slug}", which is not a grantable system role`);
    }
  }

  return roles;
}

export const MAIN_APP_SYSTEM_ROLES: SystemRoleDefinition[] = buildSystemRoles(pluginsConfig);
