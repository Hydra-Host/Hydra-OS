export { RBAC_CONFIG } from './constants';
export { MAIN_APP_PERMISSIONS } from './main-app-permissions';
export { PRISMA_CLIENT, RbacResolverService } from './rbac-resolver.service';
export { RbacModule } from './rbac.module';
export type { RbacModuleOptions } from './rbac.module';
export { RbacService } from './rbac.service';
export { seedRbac } from './seed';
export {
  OWNER_MANAGEMENT_PERMISSION,
  SYSTEM_ROLE_SLUG_BY_MEMBERSHIP_ROLE,
  isMutatingPermission,
  isOwnerCapable,
  membershipRoleForRole,
  normalizePermissionSet,
  operatorScopeKeys,
  ownerManagementLockKey,
  permissionKey,
  permissionsBelongToCatalog,
  requireSystemRoleId,
  roleBelongsToCatalog,
  rolePermissionKeys,
  strictlyDominates,
  tenantScopeCatalog,
} from './types';
export type {
  PermissionAudienceOptions,
  PermissionDefinition,
  RbacConfig,
  RoleAssignmentContext,
  RoleAssignmentEmit,
  RolePermissionSource,
  RoleSnapshot,
  RoleUpdateEmit,
  SystemRoleDefinition,
  TransactionEmit,
} from './types';
