// the live OS layers layer-forge publishes in its liveOS group, and the zone controller image tree each one boots
export const LIVE_OS_FLAVORS = ['light', 'full'] as const;
export type LiveOsFlavor = (typeof LIVE_OS_FLAVORS)[number];

export const LIVE_OS_SLUGS = ['brokkr-live', 'brokkr-live-light'] as const;
export type LiveOsSlug = (typeof LIVE_OS_SLUGS)[number];

export const LIVE_OS: Readonly<Record<LiveOsSlug, { flavor: LiveOsFlavor }>> = {
  'brokkr-live': { flavor: 'full' },
  'brokkr-live-light': { flavor: 'light' },
};

export const DEFAULT_LIVE_OS: LiveOsSlug = 'brokkr-live';

// the rescue layer the lifecycle sets while a provision or wipe boots live; never a live OS choice
export const LIFECYCLE_LIVE_BOOT_SLUG = 'brokkr-discovery';

export function isLifecycleLiveBoot(slug: unknown): boolean {
  return slug === LIFECYCLE_LIVE_BOOT_SLUG;
}

export function isLiveOsSlug(slug: unknown): slug is LiveOsSlug {
  return LIVE_OS_SLUGS.some((candidate) => candidate === slug);
}

export const LIVE_OS_SOURCES = ['server', 'commission', 'zone', 'platform', 'default'] as const;
export type LiveOsSource = (typeof LIVE_OS_SOURCES)[number];

const LEVEL_ORDER = ['server', 'commission', 'zone', 'platform'] as const;

export type LiveOsLevels = Record<(typeof LEVEL_ORDER)[number], string | null>;

export interface ResolvedLiveOs {
  slug: LiveOsSlug;
  source: LiveOsSource;
}

// a level naming a slug outside LIVE_OS is skipped, so a layer the manifest renamed falls through to the next level
export function resolveLiveOs(levels: LiveOsLevels): ResolvedLiveOs {
  for (const source of LEVEL_ORDER) {
    const slug = levels[source];
    if (isLiveOsSlug(slug)) return { slug, source };
  }
  return { slug: DEFAULT_LIVE_OS, source: 'default' };
}
