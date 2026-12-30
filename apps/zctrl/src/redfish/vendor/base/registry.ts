import { AivresVendorProfile } from '../aivres/index.js';
import { AmiVendorProfile } from '../ami/index.js';
import { CiscoVendorProfile } from '../cisco/index.js';
import { DellVendorProfile } from '../dell/index.js';
import { HpVendorProfile } from '../hpe/index.js';
import { LenovoVendorProfile } from '../lenovo/index.js';
import { SupermicroVendorProfile } from '../supermicro/index.js';
import type { RedfishDevice } from './base.js';
import { pinnedStackDefinition } from './device-pin.js';
import { BaseVendorProfile, DefaultVendorProfile } from './vendor-profile.js';

/** Fallback when a device's tag matches no brand — carries the base defaults. */
export const DEFAULT_VENDOR_PROFILE: BaseVendorProfile = new DefaultVendorProfile();

export type VendorProfileClass = new () => BaseVendorProfile;

export interface VendorRegistry {
  /** Resolve `RedfishDevice.tag()` to its brand profile; unmatched → default. */
  resolve(tag: string): BaseVendorProfile;
  /** Discovery-time tags are still bare (`vendor..`), where narrow `tagPattern`s silently miss. */
  resolveForDiscovery(tag: string): BaseVendorProfile;
  /** The listed instance of a brand class, the same one that `resolve` returns. */
  profileOf(profileClass: VendorProfileClass): BaseVendorProfile;
}

// List order is match priority: the first `tagPattern` match wins, so a brand needing several entries lists
// the most specific first; model-level variance is handled inside the brand profile, not here.
function brandVendorProfiles(): BaseVendorProfile[] {
  return [
    new AivresVendorProfile(),
    new AmiVendorProfile(),
    new CiscoVendorProfile(),
    new DellVendorProfile(),
    new HpVendorProfile(),
    new LenovoVendorProfile(),
    new SupermicroVendorProfile(),
  ];
}

/** `buildProfiles` runs once, on the first resolve. */
export function createVendorRegistry(buildProfiles: () => readonly BaseVendorProfile[]): VendorRegistry {
  let profiles: readonly BaseVendorProfile[] | undefined;
  const loaded = (): readonly BaseVendorProfile[] => (profiles ??= buildProfiles());
  return {
    resolve: (tag) => loaded().find((profile) => profile.tagPattern.test(tag)) ?? DEFAULT_VENDOR_PROFILE,
    resolveForDiscovery: (tag) =>
      loaded().find((profile) => (profile.discoveryTagPattern ?? profile.tagPattern).test(tag)) ??
      DEFAULT_VENDOR_PROFILE,
    profileOf: (profileClass) => {
      const profile = loaded().find((candidate) => candidate instanceof profileClass);
      if (profile === undefined) throw new Error(`${profileClass.name} is not a listed vendor profile`);
      return profile;
    },
  };
}

const brandRegistry = createVendorRegistry(brandVendorProfiles);

export function resolveVendorProfile(tag: string): BaseVendorProfile {
  return brandRegistry.resolve(tag);
}

export function resolveVendorProfileForDiscovery(tag: string): BaseVendorProfile {
  return brandRegistry.resolveForDiscovery(tag);
}

export function vendorProfileOf(profileClass: VendorProfileClass): BaseVendorProfile {
  return brandRegistry.profileOf(profileClass);
}

/** the pinned routing stack's profile, or today's per-call tag routing for a device no session opened */
export function vendorProfileFor(device: RedfishDevice): BaseVendorProfile {
  return pinnedStackDefinition(device)?.profile() ?? resolveVendorProfile(device.tag());
}
