import { useMemo } from 'react';

import { holdsPermission, organizationPermissions, ORGANIZATIONS_QUERY } from '~/hooks/organizations-query';
import { usePermissionOrganizationId } from '~/hooks/use-permission-organization-id';
import { tsr } from '~/lib/api';

export interface ActionGate {
  visible: boolean;
  disabled: boolean;
}

export function usePermissions(): {
  permissions: Set<string>;
  can: (resource: string, action: string) => boolean;
  /** An action hides only once permissions are known to exclude it; while they load it renders disabled, so it does not flash. */
  gate: (resource: string, action: string) => ActionGate;
  isLoading: boolean;
} {
  const { organizationId, isPending: isOrganizationIdPending } = usePermissionOrganizationId();

  const { data: organizationsData, isPending: isOrganizationsPending } =
    tsr.listOrganizations.useQuery(ORGANIZATIONS_QUERY);

  const organizationsPage = organizationsData?.body;
  const isLoading = isOrganizationIdPending || isOrganizationsPending;

  return useMemo(() => {
    const permissions = organizationPermissions(organizationsPage, organizationId);
    const can = (resource: string, action: string) => holdsPermission(permissions, resource, action);
    return {
      permissions,
      can,
      gate: (resource: string, action: string) => ({
        visible: isLoading || can(resource, action),
        disabled: isLoading,
      }),
      isLoading,
    };
  }, [organizationsPage, organizationId, isLoading]);
}
