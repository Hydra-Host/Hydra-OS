import type { NavView } from '@hydrahost/plugin-sdk';
import { DefaultLeafLink, AppSidebar as SharedAppSidebar, type LeafLinkProps } from '@repo/ui/components/app-sidebar';
import { safeInternalPath, type NavLeaf, type NavSection } from '@repo/ui/lib/nav';

import {
  PINNED_STORAGE_KEY,
  RECENT_STORAGE_KEY,
  followInternalNavClick,
  notifyNavPopupResult,
  openNavPopup,
} from '~/lib/nav';
import { NAV_VIEW_STORAGE_SUFFIXES } from '~/lib/nav-view';
import { findPublicPluginRoute, usePluginRegistry } from '~/plugin-host';
import { OperatorViewBanner } from './operator-view-banner';

export function AppSidebar({
  sections,
  dashboard,
  view,
  operatorViewActive,
}: {
  sections: NavSection[];
  dashboard?: NavLeaf;
  view: NavView;
  /** False for a viewer without an operator view, whatever the stored choice says. */
  operatorViewActive: boolean;
}) {
  // the stored-url hooks read their key once, so each view remounts the sidebar
  const keySuffix = NAV_VIEW_STORAGE_SUFFIXES[view];
  return (
    <SharedAppSidebar
      key={view}
      sections={sections}
      dashboard={view === 'operator' ? undefined : dashboard}
      pinnedStorageKey={`${PINNED_STORAGE_KEY}${keySuffix}`}
      recentStorageKey={`${RECENT_STORAGE_KEY}${keySuffix}`}
      LeafLink={LeafLink}
      banner={operatorViewActive && view === 'operator' ? <OperatorViewBanner /> : undefined}
    />
  );
}

/** Adds the popup and public-plugin-route cases on top of the shared link. */
function LeafLink(props: LeafLinkProps) {
  const { leaf, active, className, children } = props;
  const { publicRoutes } = usePluginRegistry();
  const internalPath = safeInternalPath(leaf.url);
  const publicHref = findPublicPluginRoute(publicRoutes, leaf.url, 'navbar') ? internalPath : undefined;

  if (leaf.popup && internalPath) {
    // Real href so middle-click/cmd-click still work; a plain click
    // opens/focuses the named popup window instead.
    return (
      <a
        href={leaf.url}
        onClick={(e) => {
          e.preventDefault();
          notifyNavPopupResult(openNavPopup(leaf.url), leaf.title);
        }}
        data-slot="nav-leaf"
        className={className}
      >
        {children}
      </a>
    );
  }
  if (publicHref) {
    return (
      <a
        href={publicHref}
        draggable={false}
        data-active={active || undefined}
        aria-current={active ? 'page' : undefined}
        data-slot="nav-leaf"
        className={className}
        onClick={(event) => followInternalNavClick(event, publicHref, (href) => window.location.assign(href))}
      >
        {children}
      </a>
    );
  }
  return <DefaultLeafLink {...props} />;
}
