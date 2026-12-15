import { useSession } from '@repo/auth/client';

import type { ViewerAudienceFacts } from './plugin-host-context-query';
import { activeOrganizationIdOf } from './use-active-organization-id';
import { useViewerAudienceFacts } from './use-viewer-audience-facts';

/** The organization whose permissions gate the UI: the one that the hub acts as, else the active one of the session. */
export function permissionOrganizationId(
  facts: Pick<ViewerAudienceFacts, 'organizationId'>,
  activeOrganizationId: string | undefined,
): string | undefined {
  return facts.organizationId ?? activeOrganizationId;
}

export function usePermissionOrganizationId(): { organizationId: string | undefined; isPending: boolean } {
  const { data: session, isPending: isSessionPending } = useSession();
  // a refused request ends the pending state with no data, so the active organization gates the UI
  const { isPending: isHostContextPending, ...facts } = useViewerAudienceFacts();

  return {
    organizationId: permissionOrganizationId(facts, activeOrganizationIdOf(session)),
    isPending: isSessionPending || isHostContextPending,
  };
}
