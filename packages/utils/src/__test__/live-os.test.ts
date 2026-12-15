import { describe, expect, it } from 'vitest';
import { DEFAULT_LIVE_OS, isLifecycleLiveBoot, isLiveOsSlug, LIVE_OS, LIVE_OS_SLUGS, resolveLiveOs } from '../live-os';

const none = { server: null, commission: null, zone: null, platform: null };

describe('LIVE_OS', () => {
  it('maps every live OS slug to a zctrl flavor', () => {
    expect(LIVE_OS_SLUGS.map((slug) => LIVE_OS[slug].flavor)).toEqual(['full', 'light']);
  });

  it('recognizes only the live OS slugs', () => {
    expect(isLiveOsSlug('brokkr-live-light')).toBe(true);
    expect(isLiveOsSlug('brokkr-discovery')).toBe(false);
    expect(isLiveOsSlug('ubuntu-rescue-os')).toBe(false);
    expect(isLiveOsSlug(undefined)).toBe(false);
  });

  it('recognizes only the lifecycle boot slug as the lifecycle live boot', () => {
    expect(isLifecycleLiveBoot('brokkr-discovery')).toBe(true);
    expect(isLifecycleLiveBoot('brokkr-live')).toBe(false);
    expect(isLifecycleLiveBoot(undefined)).toBe(false);
  });
});

describe('resolveLiveOs', () => {
  it('falls back to the default when no level is set', () => {
    expect(resolveLiveOs(none)).toEqual({ slug: DEFAULT_LIVE_OS, source: 'default' });
  });

  it('takes the first set level: server, then commission, then zone, then platform', () => {
    expect(resolveLiveOs({ ...none, platform: 'brokkr-live-light' })).toEqual({
      slug: 'brokkr-live-light',
      source: 'platform',
    });
    expect(resolveLiveOs({ ...none, zone: 'brokkr-live-light', platform: 'brokkr-live' })).toEqual({
      slug: 'brokkr-live-light',
      source: 'zone',
    });
    expect(resolveLiveOs({ ...none, commission: 'brokkr-live', zone: 'brokkr-live-light' })).toEqual({
      slug: 'brokkr-live',
      source: 'commission',
    });
    expect(
      resolveLiveOs({
        server: 'brokkr-live-light',
        commission: 'brokkr-live',
        zone: 'brokkr-live',
        platform: 'brokkr-live',
      }),
    ).toEqual({ slug: 'brokkr-live-light', source: 'server' });
  });

  it('skips a level whose slug is not a live OS', () => {
    expect(resolveLiveOs({ ...none, server: 'brokkr-discovery', zone: 'brokkr-live-light' })).toEqual({
      slug: 'brokkr-live-light',
      source: 'zone',
    });
  });
});
