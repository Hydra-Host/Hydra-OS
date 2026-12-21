import { contributionAllowed, type NavView, type SidebarNavContribution } from '@hydrahost/plugin-sdk';
import { isRecord } from '@repo/utils';
import { Puzzle } from 'lucide-react';

import type { NavLeaf, NavSection } from '@repo/ui/lib/nav';

import { DEFAULT_NAV_VIEW } from '~/lib/nav-view';

import { wrapPluginIcon } from './safe-plugin-icon';

function isSidebarNavContribution(contribution: unknown): contribution is SidebarNavContribution {
  return isRecord(contribution) && typeof contribution.to === 'string' && typeof contribution.label === 'string';
}

function compareRank(a: number | undefined, b: number | undefined): number {
  const left = a ?? Number.POSITIVE_INFINITY;
  const right = b ?? Number.POSITIVE_INFINITY;
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

export function buildPluginSections(
  entries: ReadonlyArray<{ pluginId: string; contribution: unknown }>,
  can: (resource: string, action: string) => boolean,
  isLoadingPermissions: boolean,
  view: NavView,
): NavSection[] {
  const bySection = new Map<string, NavSection>();
  // an ungated operator item has no key of its own, so it follows the gated ones: a viewer who holds none sees no operator view
  const operatorViewOpen =
    view !== 'operator' ||
    entries.some(({ contribution }) => {
      if (!isSidebarNavContribution(contribution) || contribution.view !== 'operator') return false;
      return (
        contribution.requiredPermission !== undefined &&
        contributionAllowed(contribution.requiredPermission, can, isLoadingPermissions)
      );
    });
  if (!operatorViewOpen) return [];
  const itemRanks = new WeakMap<NavLeaf, number | undefined>();
  const sectionRanks = new Map<string, number>();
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
    const leaf: NavLeaf = {
      title: c.label,
      url: c.to,
      icon: leafIcon,
      external: c.external,
      popup: c.popup,
      tabs: c.tabs?.map((tab) => ({ title: tab.label, url: tab.to })),
    };
    itemRanks.set(leaf, c.rank);
    section.items.push(leaf);
    if (c.sectionRank !== undefined) {
      sectionRanks.set(key, Math.min(sectionRanks.get(key) ?? c.sectionRank, c.sectionRank));
    }
  }
  const sections = [...bySection.entries()].map(([key, section]) => ({
    key,
    section: { ...section, items: [...section.items].sort((a, b) => compareRank(itemRanks.get(a), itemRanks.get(b))) },
  }));
  sections.sort((a, b) => compareRank(sectionRanks.get(a.key), sectionRanks.get(b.key)));
  return sections.map(({ section }) => section);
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
