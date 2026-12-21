import { GlobalZoneProvider } from '@repo/domain-ui/components/global-zone';
import type { ReactNode } from 'react';

import { useZoneCatalog } from '~/components/filter-fields';

/**
 * The catalog answers for the session's org, which runs ahead of `organizationId` while an org switch settles.
 * An empty catalog names no org, so it never confirms that a stored zone is gone.
 */
export function activeOrgZones<T extends { organizationId: string }>(zones: T[], organizationId: string) {
  return zones.length > 0 && zones.every((zone) => zone.organizationId === organizationId) ? zones : undefined;
}

export function GlobalZoneScope({ organizationId, children }: { organizationId: string; children: ReactNode }) {
  const { data } = useZoneCatalog();
  return (
    <GlobalZoneProvider
      storageKey={`hydraos-global-zone:${organizationId}`}
      zones={data?.status === 200 ? activeOrgZones(data.body.data, organizationId) : undefined}
    >
      {children}
    </GlobalZoneProvider>
  );
}
