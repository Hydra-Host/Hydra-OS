import type { NavView, SidebarNavContribution } from '@hydrahost/plugin-sdk';
import { isRecord } from '@repo/utils';
import { Puzzle } from 'lucide-react';

import type { NavSection } from '@repo/ui/lib/nav';

import { DEFAULT_NAV_VIEW } from '~/lib/nav-view';

import { contributionAllowed } from './contribution-permission';
import { wrapPluginIcon } from './safe-plugin-icon';

function isSidebarNavContribution(contribution: unknown): contribution is SidebarNavContribution {
  return isRecord(contribution) && typeof contribution.to === 'string' && typeof contribution.label === 'string';
}

export function buildPluginSections(
  entries: ReadonlyArray<{ pluginId: string; contribution: unknown }>,
  can: (resource: string, action: string) => boolean,
  isLoadingPermissions: boolean,
  view: NavView,
): NavSection[] {
  const bySection = new Map<string, NavSection>();
  for (const entry of entries) {
    if (!isSidebarNavContribution(entry.contribution)) continue;
    const c = entry.contribution;
    if ((c.view ?? DEFAULT_NAV_VIEW) !== view) continue;
    if (!contributionAllowed(c.requiredPermission, can, isLoadingPermissions)) continue;
    const title = c.section ?? 'Plugins';
    const key = title.toLowerCase();
    const sectionIcon = c.sectionIcon ? wrapPluginIcon(entry.pluginId, c.sectionIcon, Puzzle) : Puzzle;
    const leafIcon = c.icon ? wrapPluginIcon(entry.pluginId, c.icon, Puzzle) : Puzzle;
    let section = bySection.get(key);
    if (!section) {
      section = { title, icon: sectionIcon, items: [] };
      bySection.set(key, section);
    } else if (c.sectionIcon && section.icon === Puzzle) {
      section.icon = sectionIcon;
    }
    section.items.push({
      title: c.label,
      url: c.to,
      icon: leafIcon,
      external: c.external,
      popup: c.popup,
      tabs: c.tabs?.map((tab) => ({ title: tab.label, url: tab.to })),
    });
  }
  return [...bySection.values()];
}

/** Reports the operator view unavailable while permissions load, because gated items stay hidden until then. */
export function resolvePluginNav(
  entries: ReadonlyArray<{ pluginId: string; contribution: unknown }>,
  can: (resource: string, action: string) => boolean,
  isLoadingPermissions: boolean,
  isOperatorAudience: boolean,
): { available: boolean; operatorSections: NavSection[] } {
  const operatorSections = buildPluginSections(entries, can, isLoadingPermissions, 'operator');
  return { available: isOperatorAudience && operatorSections.length > 0, operatorSections };
}
