import type { PluginRequiredPermission } from './slots';

/** @experimental A contribution with a `requiredPermission` stays out while the permissions load. */
export function contributionAllowed(
  requiredPermission: PluginRequiredPermission | undefined,
  can: (resource: string, action: string) => boolean,
  isLoading: boolean,
): boolean {
  if (!requiredPermission) return true;
  if (isLoading) return false;
  return can(requiredPermission.resource, requiredPermission.action);
}
