export function roleUpdateEvent(permissionsProvided: boolean) {
  return permissionsProvided
    ? { action: 'permissions-changed', actionKey: 'role.permissions-changed' }
    : { action: 'updated', actionKey: 'role.updated' };
}

export function roleUpdateMetadata(
  data: { name?: string; description?: string | null; permissions?: readonly string[] },
  before: { name: string; description: string | null },
) {
  return {
    ...(data.permissions ? { grantedKeys: [...data.permissions].sort() } : {}),
    ...(data.name !== undefined && data.name !== before.name ? { renamedFrom: before.name, renamedTo: data.name } : {}),
    ...(data.description !== undefined && data.description !== before.description ? { descriptionChanged: true } : {}),
  };
}

export const MEMBER_ROLE_CHANGED_EVENT = {
  resource: 'member',
  action: 'role-changed',
  actionKey: 'member.role-changed',
} as const;

export function memberRoleChangedFields(
  member: { userId: string; user: { email: string | null } },
  roleId: string,
  previousRoleId?: string | null,
) {
  return {
    targetLabel: member.user.email,
    metadata: {
      userId: member.userId,
      assignedRoleId: roleId,
      ...previousRoleField(previousRoleId),
    },
  };
}

export function previousRoleField(previousRoleId: string | null | undefined, key = 'previousRoleId') {
  return previousRoleId ? { [key]: previousRoleId } : {};
}
