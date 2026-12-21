import type { EntityDetailTab } from '@hydrahost/plugin-sdk';
import { activeTab, pathAfterBase, type ServerTab } from '@repo/domain-ui/hooks/server-tabs';

export function isPluginDetailPath(pathname: string, basePath: string): boolean {
  return pathAfterBase(pathname, basePath)?.startsWith('plugin/') ?? false;
}

// activeTab reads the first path segment only, and a plugin tab segment spans three
export function activePluginDetailTab(
  pathname: string,
  basePath: string,
  tabs: readonly EntityDetailTab[],
): EntityDetailTab | undefined {
  const rest = pathAfterBase(pathname, basePath);
  return rest === undefined ? undefined : tabs.find((tab) => tab.segment === rest);
}

export function resolveActiveDetailTab(
  pathname: string,
  basePath: string,
  hostTabs: readonly ServerTab[],
  pluginTabs: readonly EntityDetailTab[],
): ServerTab | undefined {
  return activeTab(pathname, basePath, hostTabs) ?? activePluginDetailTab(pathname, basePath, pluginTabs);
}
