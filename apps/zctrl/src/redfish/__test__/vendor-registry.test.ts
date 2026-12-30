import { describe, expect, it, vi } from 'vitest';

import { createVendorRegistry, DEFAULT_VENDOR_PROFILE } from '../vendor/base/registry.js';
import { BaseVendorProfile } from '../vendor/base/vendor-profile.js';

class FakeDellProfile extends BaseVendorProfile {
  readonly tagPattern = /^dell\.idrac9\..*/;
}
class FakeLenovoProfile extends BaseVendorProfile {
  readonly tagPattern = /^lenovo\.xcc3\..*/;
}
class FakeDellCatchAll extends BaseVendorProfile {
  readonly tagPattern = /^dell\..*/;
}
class FakeDellDiscoveryProfile extends BaseVendorProfile {
  readonly tagPattern = /^dell\.idrac9\..*/;
  override readonly discoveryTagPattern = /^dell\..*/;
}

describe('vendor profile registry', () => {
  it('falls back to the default profile for an unmatched tag', () => {
    const registry = createVendorRegistry(() => [new FakeDellProfile()]);
    expect(registry.resolve('supermicro.aspeed.foo')).toBe(DEFAULT_VENDOR_PROFILE);
    expect(registry.resolveForDiscovery('supermicro..')).toBe(DEFAULT_VENDOR_PROFILE);
  });

  it('resolves a listed brand by tag pattern', () => {
    const dell = new FakeDellProfile();
    const lenovo = new FakeLenovoProfile();
    const registry = createVendorRegistry(() => [dell, lenovo]);
    expect(registry.resolve('dell.idrac9.poweredge')).toBe(dell);
    expect(registry.resolve('lenovo.xcc3.sr675')).toBe(lenovo);
  });

  it('returns the first listed match (list order is significant)', () => {
    const specific = new FakeDellProfile();
    const catchAll = new FakeDellCatchAll();
    const registry = createVendorRegistry(() => [specific, catchAll]);
    expect(registry.resolve('dell.idrac9.poweredge')).toBe(specific);
    expect(registry.resolve('dell.idrac8.legacy')).toBe(catchAll);
    expect(createVendorRegistry(() => [catchAll, specific]).resolve('dell.idrac9.poweredge')).toBe(catchAll);
  });

  it('builds the profile list on the first resolve and only once', () => {
    const build = vi.fn(() => [new FakeDellDiscoveryProfile()]);
    const registry = createVendorRegistry(build);
    expect(build).not.toHaveBeenCalled();
    registry.resolve('dell.idrac9.poweredge');
    registry.resolveForDiscovery('dell..');
    registry.resolve('unmatched.tag.here');
    expect(build).toHaveBeenCalledTimes(1);
  });

  it('keeps separate registries independent', () => {
    const dell = new FakeDellProfile();
    expect(createVendorRegistry(() => [dell]).resolve('dell.idrac9.poweredge')).toBe(dell);
    expect(createVendorRegistry(() => []).resolve('dell.idrac9.poweredge')).toBe(DEFAULT_VENDOR_PROFILE);
  });

  it('discovery resolution matches the bare tag via discoveryTagPattern while tagPattern still does not', () => {
    const profile = new FakeDellDiscoveryProfile();
    const registry = createVendorRegistry(() => [profile]);
    expect(registry.resolveForDiscovery('dell..')).toBe(profile);
    expect(registry.resolve('dell..')).toBe(DEFAULT_VENDOR_PROFILE);
  });

  it('returns the listed instance of a brand class', () => {
    const dell = new FakeDellProfile();
    const registry = createVendorRegistry(() => [new FakeLenovoProfile(), dell]);
    expect(registry.profileOf(FakeDellProfile)).toBe(dell);
    expect(registry.profileOf(FakeDellProfile)).toBe(registry.resolve('dell.idrac9.poweredge'));
  });

  it('throws for a brand class that is not listed', () => {
    const registry = createVendorRegistry(() => [new FakeDellProfile()]);
    expect(() => registry.profileOf(FakeLenovoProfile)).toThrow('FakeLenovoProfile is not a listed vendor profile');
  });
});
