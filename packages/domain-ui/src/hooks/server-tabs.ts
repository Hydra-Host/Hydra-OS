export interface ServerTab<G extends string = string> {
  name: string;
  /** Path segment after the base path; '' is the landing tab. */
  segment: string;
  gate?: G;
  /** Renders the label bold even when the tab is not selected. */
  emphasized?: boolean;
}

export type TabGatePasses<G extends string, Gates> = Record<G, (gates: Gates) => boolean>;

export function visibleTabs<G extends string, Gates>(
  tabs: readonly ServerTab<G>[],
  gates: Gates,
  passes: TabGatePasses<G, Gates>,
): ServerTab<G>[] {
  return tabs.filter((tab) => tab.gate === undefined || passes[tab.gate](gates));
}

export function tabHref(basePath: string, tab: ServerTab): string {
  return tab.segment === '' ? basePath : `${basePath}/${tab.segment}`;
}

/** The path below the base path without its outer slashes, or undefined when the path is not under it. */
export function pathAfterBase(pathname: string, basePath: string): string | undefined {
  if (!pathname.startsWith(basePath)) return undefined;
  return pathname.slice(basePath.length).replace(/^\/+|\/+$/g, '');
}

export function activeTab<G extends string>(
  pathname: string,
  basePath: string,
  tabs: readonly ServerTab<G>[],
): ServerTab<G> | undefined {
  const rest = pathAfterBase(pathname, basePath);
  if (rest === undefined) return undefined;
  const segment = rest.split('/')[0] ?? '';
  return tabs.find((tab) => tab.segment === segment);
}

/** Appends a related-record count to each tab whose segment is a key of `counts`, e.g. `VLANs (7)`. */
export function withTabCounts<G extends string>(
  tabs: readonly ServerTab<G>[],
  counts: Partial<Record<string, number>>,
): ServerTab<G>[] {
  return tabs.map((tab) => {
    const count = counts[tab.segment];
    return count === undefined ? tab : { ...tab, name: `${tab.name} (${count})` };
  });
}
