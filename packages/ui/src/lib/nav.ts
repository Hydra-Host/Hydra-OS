import type { ComponentType, ReactNode } from 'react';
import { useCallback, useEffect, useMemo } from 'react';

import { useStoredUrls } from '../hooks/use-stored-urls';

export type NavIcon = ComponentType<{ className?: string }>;

export interface NavTab {
  title: string;
  url: string;
}

export interface NavLeaf {
  title: string;
  url: string;
  icon: NavIcon;
  external?: boolean;
  /** Open in a named popup window (re-focused on later clicks) instead of navigating. */
  popup?: boolean;
  /** List pages shown as tabs on each other's page; the sidebar lists only the leaf, which opens the first. */
  tabs?: NavTab[];
  /** Shown at the row's end: a count, a status dot. */
  badge?: ReactNode;
}

export interface NavSection {
  title: string;
  icon: NavIcon;
  items: NavLeaf[];
}

export interface FlatLeaf extends NavLeaf {
  sectionTitle: string | null;
}

export function isUrlActive(pathname: string, url: string): boolean {
  if (url === '/') return pathname === '/';
  return pathname === url || pathname.startsWith(url + '/');
}

function leafUrls(leaf: Pick<NavLeaf, 'url' | 'tabs'>): string[] {
  return [leaf.url, ...(leaf.tabs ?? []).map((tab) => tab.url)];
}

export function isLeafActive(pathname: string, leaf: Pick<NavLeaf, 'url' | 'tabs'>): boolean {
  return leafUrls(leaf).some((url) => isUrlActive(pathname, url));
}

function isProtocolRelative(to: string): boolean {
  return to.startsWith('//') || to.startsWith('/\\');
}

export function safeExternalHref(to: string): string | undefined {
  if (/^https?:\/\//i.test(to)) return to;
  return to.startsWith('/') && !isProtocolRelative(to) ? to : undefined;
}

export function safeInternalPath(to: string): string | undefined {
  return to.startsWith('/') && !isProtocolRelative(to) ? to : undefined;
}

/** Every leaf labelled with its section, each followed by its other tab pages labelled "Section · Leaf". */
export function getAllLeaves(sections: NavSection[]): FlatLeaf[] {
  return sections.flatMap((section) =>
    section.items.flatMap((leaf) => [
      { ...leaf, sectionTitle: section.title },
      ...(leaf.tabs ?? [])
        .filter((tab) => tab.url !== leaf.url)
        .map((tab) => ({
          title: tab.title,
          url: tab.url,
          icon: leaf.icon,
          sectionTitle: `${section.title} · ${leaf.title}`,
        })),
    ]),
  );
}

/** Leaves for stored urls, in order, skipping urls the nav no longer has. */
export function resolveLeaves(sections: NavSection[], urls: string[]): FlatLeaf[] {
  const all = getAllLeaves(sections);
  return urls.flatMap((url) => all.filter((leaf) => leaf.url === url).slice(0, 1));
}

function sharedSegmentCount(a: string, b: string): number {
  const as = a.split('/').filter(Boolean);
  const bs = b.split('/').filter(Boolean);
  let n = 0;
  while (n < as.length && n < bs.length && as[n] === bs[n]) n++;
  return n;
}

export function getNavSectionForPathname(sections: NavSection[], pathname: string): NavSection | null {
  let exact: { section: NavSection; length: number } | null = null;
  let prefix: { section: NavSection; segments: number } | null = null;
  for (const section of sections) {
    for (const url of section.items.flatMap(leafUrls)) {
      if (isUrlActive(pathname, url) && url.length > (exact?.length ?? -1)) {
        exact = { section, length: url.length };
      }
      const segments = sharedSegmentCount(pathname, url);
      if (segments > 0 && segments > (prefix?.segments ?? 0)) {
        prefix = { section, segments };
      }
    }
  }
  return exact?.section ?? prefix?.section ?? null;
}

const RECENT_LIMIT = 8;

/** Most recently visited nav leaves, current page first. */
export function useRecentLeaves(sections: NavSection[], pathname: string, storageKey: string): FlatLeaf[] {
  const [recentUrls, setRecentUrls] = useStoredUrls(storageKey);

  useEffect(() => {
    const current = getAllLeaves(sections)
      .filter((leaf) => isUrlActive(pathname, leaf.url))
      .sort((a, b) => b.url.length - a.url.length)[0];
    if (!current) return;
    setRecentUrls((prev) =>
      prev[0] === current.url
        ? prev
        : [current.url, ...prev.filter((url) => url !== current.url)].slice(0, RECENT_LIMIT),
    );
  }, [sections, pathname, setRecentUrls]);

  return useMemo(() => resolveLeaves(sections, recentUrls), [recentUrls, sections]);
}

export function usePinnedLeaves(storageKey: string): {
  pinnedUrls: string[];
  isPinned: (url: string) => boolean;
  togglePin: (url: string) => void;
  reorderPin: (fromUrl: string, toUrl: string, position: 'above' | 'below') => void;
} {
  const [pinnedUrls, setPinnedUrls] = useStoredUrls(storageKey);

  const togglePin = useCallback(
    (url: string) => {
      setPinnedUrls((prev) => (prev.includes(url) ? prev.filter((u) => u !== url) : [...prev, url]));
    },
    [setPinnedUrls],
  );

  const reorderPin = useCallback(
    (fromUrl: string, toUrl: string, position: 'above' | 'below') => {
      setPinnedUrls((prev) => {
        const fromIdx = prev.indexOf(fromUrl);
        const toIdx = prev.indexOf(toUrl);
        if (fromIdx === -1 || toIdx === -1 || fromIdx === toIdx) return prev;
        const targetIdx = toIdx + (position === 'below' ? 1 : 0);
        const insertIdx = fromIdx < targetIdx ? targetIdx - 1 : targetIdx;
        if (insertIdx === fromIdx) return prev;
        const next = prev.slice();
        const [moved] = next.splice(fromIdx, 1);
        next.splice(insertIdx, 0, moved!);
        return next;
      });
    },
    [setPinnedUrls],
  );

  const isPinned = useCallback((url: string) => pinnedUrls.includes(url), [pinnedUrls]);

  return { pinnedUrls, isPinned, togglePin, reorderPin };
}
