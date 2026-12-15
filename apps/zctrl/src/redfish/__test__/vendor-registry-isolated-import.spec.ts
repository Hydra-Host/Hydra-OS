// Characterises what the registry resolves when a fresh module graph loads only one generic handler module
// (boot, power or tee), against a graph that loads only the registry.
import { describe, expect, it, vi } from 'vitest';

const PROBE_TAGS = [
  'aivres.ast2600.kr6288-x2-a0-r0-00',
  'ami.megarac.generic',
  'cisco.cbmc.ucsc-c240',
  'dell.idrac9.r750',
  'hp.ilo5.dl380',
  'lenovo.xcc3.sr675',
  'supermicro.aspeed.sys-421ge',
  'unknown.bmc.model',
];

const ALL_BRANDS_RESOLVED = [
  'AivresVendorProfile',
  'AmiVendorProfile',
  'CiscoVendorProfile',
  'DellVendorProfile',
  'HpVendorProfile',
  'LenovoVendorProfile',
  'SupermicroVendorProfile',
  'default',
];

const NOTHING_REGISTERED = PROBE_TAGS.map(() => 'default');

async function resolveInIsolatedGraph(load: () => Promise<unknown>): Promise<string[]> {
  vi.resetModules();
  await load();
  const { DEFAULT_VENDOR_PROFILE, resolveVendorProfile } = await import('../vendor/base/registry.js');
  return PROBE_TAGS.map((tag) => {
    const profile = resolveVendorProfile(tag);
    return profile === DEFAULT_VENDOR_PROFILE ? 'default' : profile.constructor.name;
  });
}

describe('vendor registry after an isolated handler import', () => {
  it('resolves every brand after importing only base/boot', async () => {
    expect(await resolveInIsolatedGraph(() => import('../vendor/base/boot.js'))).toEqual(ALL_BRANDS_RESOLVED);
  });

  it('resolves every brand after importing only base/power', async () => {
    expect(await resolveInIsolatedGraph(() => import('../vendor/base/power.js'))).toEqual(ALL_BRANDS_RESOLVED);
  });

  it('resolves every brand after importing only base/tee', async () => {
    expect(await resolveInIsolatedGraph(() => import('../vendor/base/tee.js'))).toEqual(ALL_BRANDS_RESOLVED);
  });

  it('resolves nothing but the default after importing only base/registry', async () => {
    expect(await resolveInIsolatedGraph(() => import('../vendor/base/registry.js'))).toEqual(NOTHING_REGISTERED);
  });
});
