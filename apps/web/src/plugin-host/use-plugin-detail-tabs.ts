import {
  applicableEntityDetailTabs,
  entityDetailTabAppliesKey,
  entityDetailTabs,
  readEntityDetailTabApplies,
  type DetailTabEntity,
  type EntityDetailTab,
} from '@hydrahost/plugin-sdk';
import { useQueries } from '@tanstack/react-query';

import { useActiveOrganizationId } from '~/hooks/use-active-organization-id';
import { usePermissions } from '~/hooks/use-permissions';

import { usePluginRegistry } from './plugin-registry-provider';

export function usePluginDetailTabs(entity: DetailTabEntity, entityId: string): EntityDetailTab[] {
  const registry = usePluginRegistry();
  const { can, isLoading } = usePermissions();
  const organizationId = useActiveOrganizationId();
  const tabs = entityDetailTabs(registry.slots.get('entity-detail-tabs') ?? [], entity, can, isLoading);
  const answers = useQueries({
    queries:
      organizationId === undefined
        ? []
        : tabs.map((tab) => ({
            queryKey: entityDetailTabAppliesKey(tab, entityId, organizationId),
            queryFn: ({ signal }: { signal: AbortSignal }) =>
              readEntityDetailTabApplies(tab, { entityId, organizationId, signal }),
            enabled: tab.contribution.applies !== undefined,
            retry: false,
          })),
  });
  return applicableEntityDetailTabs(tabs, answers);
}
