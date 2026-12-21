import { contributionAllowed } from './contribution-permission';
import { isSlotComponent } from './slot-component';
import {
  ENTITY_DETAIL_TAB_APPLIES_QUERY_KEY,
  type DetailTabEntity,
  type EntityDetailTabAppliesInput,
  type EntityDetailTabsContribution,
} from './slots';

/** @experimental */
export interface EntityDetailTab {
  /** The tab label. */
  name: string;
  /** `plugin/<pluginId>/<segment>`: the path of the tab after the base path of the entity page. */
  segment: string;
  pluginId: string;
  contribution: EntityDetailTabsContribution;
}

const SEGMENT = /^[a-z0-9-]+$/;

function isEntityDetailTabsContribution(contribution: unknown): contribution is EntityDetailTabsContribution {
  return (
    typeof contribution === 'object' &&
    contribution !== null &&
    !Array.isArray(contribution) &&
    'entity' in contribution &&
    (contribution.entity === 'device' || contribution.entity === 'zone') &&
    'segment' in contribution &&
    typeof contribution.segment === 'string' &&
    SEGMENT.test(contribution.segment) &&
    'label' in contribution &&
    typeof contribution.label === 'string' &&
    'component' in contribution &&
    isSlotComponent(contribution.component)
  );
}

/** @experimental The `entity-detail-tabs` contributions of one entity that the member may see, in registry order. */
export function entityDetailTabs(
  entries: ReadonlyArray<{ pluginId: string; contribution: unknown }>,
  entity: DetailTabEntity,
  can: (resource: string, action: string) => boolean,
  isLoadingPermissions: boolean,
): EntityDetailTab[] {
  const tabs: EntityDetailTab[] = [];
  for (const { pluginId, contribution } of entries) {
    if (!isEntityDetailTabsContribution(contribution) || contribution.entity !== entity) continue;
    if (!contributionAllowed(contribution.requiredPermission, can, isLoadingPermissions)) continue;
    tabs.push({
      name: contribution.label,
      segment: `plugin/${pluginId}/${contribution.segment}`,
      pluginId,
      contribution,
    });
  }
  return tabs;
}

/** @experimental The contribution that `<page>/plugin/<pluginId>/<segment>` opens, without the permission check. */
export function findEntityDetailTab(
  entries: ReadonlyArray<{ pluginId: string; contribution: unknown }>,
  entity: DetailTabEntity,
  pluginId: string,
  segment: string,
): EntityDetailTabsContribution | undefined {
  for (const entry of entries) {
    const { contribution } = entry;
    if (
      entry.pluginId === pluginId &&
      isEntityDetailTabsContribution(contribution) &&
      contribution.entity === entity &&
      contribution.segment === segment
    ) {
      return contribution;
    }
  }
  return undefined;
}

/** @experimental The cache key of a tab's `applies` answer; pages that share the key share the cached answer. */
export function entityDetailTabAppliesKey(
  tab: EntityDetailTab,
  entityId: string,
  organizationId: string,
): readonly [typeof ENTITY_DETAIL_TAB_APPLIES_QUERY_KEY, string, string, string, string] {
  return [ENTITY_DETAIL_TAB_APPLIES_QUERY_KEY, tab.pluginId, tab.contribution.segment, entityId, organizationId];
}

/** @experimental Asks a tab's `applies`; a tab with none applies. */
export async function readEntityDetailTabApplies(
  tab: EntityDetailTab,
  input: EntityDetailTabAppliesInput,
): Promise<boolean> {
  return (await tab.contribution.applies?.(input)) ?? true;
}

/** @experimental Filters `tabs` by their `applies` answers, in the same order: a tab that asks waits for a yes,
 * so loading, a no and a failure all keep it out. */
export function applicableEntityDetailTabs(
  tabs: readonly EntityDetailTab[],
  answers: ReadonlyArray<{ data?: boolean } | undefined>,
): EntityDetailTab[] {
  return tabs.filter((tab, index) => tab.contribution.applies === undefined || answers[index]?.data === true);
}
