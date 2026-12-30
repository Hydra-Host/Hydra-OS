import { isRecord } from '@repo/utils';

export const ROLE_CONFLICT_TEXT =
  'This role was changed by someone else. Close this dialog, reopen the role to see its current version and apply your change again.';

export function isRoleVersionConflict(error: unknown): boolean {
  return isRecord(error) && error.status === 409;
}

export function loadedRoleVersion(updatedAt: Date | string): string {
  return new Date(updatedAt).toISOString();
}
