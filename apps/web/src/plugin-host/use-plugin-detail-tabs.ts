import { ENTITY_DETAIL_TAB_APPLIES_QUERY_KEY, type DetailTabEntity } from '@hydrahost/plugin-sdk';
import { useQueries } from '@tanstack/react-query';

import { useActiveOrganizationId } from '~/hooks/use-active-organization-id';
import { usePermissions } from '~/hooks/use-permissions';

import { pluginDetailTabs, type PluginDetailTab } from './entity-detail-tabs';
import { usePluginRegistry } from './plugin-registry-provider';

export function usePluginDetailTabs(entity: DetailTabEntity, entityId: string): PluginDetailTab[] {
  const registry = usePluginRegistry();
  const { can, isLoading } = usePermissions();
  const organizationId = useActiveOrganizationId();
  const tabs = pluginDetailTabs(registry.slots.get('entity-detail-tabs') ?? [], entity, can, isLoading);
  const answers = useQueries({
    queries:
      organizationId === undefined
        ? []
        : tabs.map(({ pluginId, contribution }) => ({
            queryKey: [ENTITY_DETAIL_TAB_APPLIES_QUERY_KEY, pluginId, contribution.segment, entityId, organizationId],
            queryFn: async ({ signal }: { signal: AbortSignal }) =>
              (await contribution.applies?.({ entityId, organizationId, signal })) ?? true,
            enabled: contribution.applies !== undefined,
            retry: false,
          })),
  });
  // a tab that asks whether it applies waits for a yes: loading, a no and a failure all keep it out
  return tabs.filter((tab, index) => tab.contribution.applies === undefined || answers[index]?.data === true);
}
