// Pins the production brand registration: tag-to-profile resolution, the default fallback, the seven-entry
// priority order and single registration across repeated imports, all through the real register-brands module.
import { describe, expect, it, vi } from 'vitest';

import '../vendor/base/register-brands.js';
import {
  DEFAULT_VENDOR_PROFILE,
  resolveVendorProfile,
  resolveVendorProfileForDiscovery,
} from '../vendor/base/registry.js';
import { BaseVendorProfile } from '../vendor/base/vendor-profile.js';

const BRAND_ORDER = [
  'AivresVendorProfile',
  'AmiVendorProfile',
  'CiscoVendorProfile',
  'DellVendorProfile',
  'HpVendorProfile',
  'LenovoVendorProfile',
  'SupermicroVendorProfile',
];

const RESOLVE_TABLE: Array<[tag: string, profileClass: string]> = [
  ['aivres.ast2600.kr6288-x2-a0-r0-00', 'AivresVendorProfile'],
  ['aivres..', 'AivresVendorProfile'],
  ['ami.megarac.generic', 'AmiVendorProfile'],
  ['ami..', 'AmiVendorProfile'],
  ['cisco.cbmc.ucsc-c240', 'CiscoVendorProfile'],
  ['dell.idrac9.r750', 'DellVendorProfile'],
  ['hp.ilo5.dl380', 'HpVendorProfile'],
  ['hp..', 'HpVendorProfile'],
  ['lenovo.xcc3.sr675', 'LenovoVendorProfile'],
  ['supermicro.aspeed.sys-421ge', 'SupermicroVendorProfile'],
  ['supermicro.openbmc.x13', 'SupermicroVendorProfile'],
  ['supermicro..', 'SupermicroVendorProfile'],
];

const RESOLVE_DEFAULT_TAGS = [
  '',
  'unknown.bmc.model',
  'cisco.imc.c220',
  'cisco..',
  'dell.idrac8.r730',
  'dell..',
  'hpe.ilo5.dl380',
  'lenovo.xcc.sr650',
  'lenovo..',
  'Dell.idrac9.r750',
  'x.dell.idrac9.r750',
];

const DISCOVERY_TABLE: Array<[tag: string, profileClass: string]> = [
  ['aivres..', 'AivresVendorProfile'],
  ['ami..', 'AmiVendorProfile'],
  ['cisco..', 'CiscoVendorProfile'],
  ['ciscosystems..', 'CiscoVendorProfile'],
  ['cisco.cbmc.ucsc-c240', 'CiscoVendorProfile'],
  ['dell..', 'DellVendorProfile'],
  ['dell.idrac8.r730', 'DellVendorProfile'],
  ['hp..', 'HpVendorProfile'],
  ['lenovo..', 'LenovoVendorProfile'],
  ['lenovo.xcc.sr650', 'LenovoVendorProfile'],
  ['supermicro..', 'SupermicroVendorProfile'],
];

const DISCOVERY_DEFAULT_TAGS = ['', '..', 'unknown..', 'hpe..', 'Dell..'];

function isProfileList(value: unknown): value is BaseVendorProfile[] {
  return (
    Array.isArray(value) && value.length > 0 && value.every((entry: unknown) => entry instanceof BaseVendorProfile)
  );
}

function registeredProfiles(): BaseVendorProfile[] {
  const find = vi.spyOn(Array.prototype, 'find');
  resolveVendorProfile('pin.unmatched.tag');
  const contexts: unknown[] = [...find.mock.contexts];
  find.mockRestore();
  const lists = contexts.filter(isProfileList);
  expect(lists).toHaveLength(1);
  return lists[0] ?? [];
}

describe('production vendor registration', () => {
  it.each(RESOLVE_TABLE)('resolves %j to %s', (tag, profileClass) => {
    expect(resolveVendorProfile(tag).constructor.name).toBe(profileClass);
  });

  it.each(RESOLVE_DEFAULT_TAGS)('resolves %j to the default profile', (tag) => {
    expect(resolveVendorProfile(tag)).toBe(DEFAULT_VENDOR_PROFILE);
  });

  it.each(DISCOVERY_TABLE)('resolves discovery tag %j to %s', (tag, profileClass) => {
    expect(resolveVendorProfileForDiscovery(tag).constructor.name).toBe(profileClass);
  });

  it.each(DISCOVERY_DEFAULT_TAGS)('resolves discovery tag %j to the default profile', (tag) => {
    expect(resolveVendorProfileForDiscovery(tag)).toBe(DEFAULT_VENDOR_PROFILE);
  });

  it('registers exactly the seven brands in priority order', async () => {
    const [
      { AivresVendorProfile },
      { AmiVendorProfile },
      { CiscoVendorProfile },
      { DellVendorProfile },
      { HpVendorProfile },
      { LenovoVendorProfile },
      { SupermicroVendorProfile },
    ] = await Promise.all([
      import('../vendor/aivres/index.js'),
      import('../vendor/ami/index.js'),
      import('../vendor/cisco/index.js'),
      import('../vendor/dell/index.js'),
      import('../vendor/hpe/index.js'),
      import('../vendor/lenovo/index.js'),
      import('../vendor/supermicro/index.js'),
    ]);
    const registered = registeredProfiles();

    expect(registered.map((profile) => profile.constructor.name)).toEqual(BRAND_ORDER);
    expect(registered.map((profile) => profile.constructor)).toEqual([
      AivresVendorProfile,
      AmiVendorProfile,
      CiscoVendorProfile,
      DellVendorProfile,
      HpVendorProfile,
      LenovoVendorProfile,
      SupermicroVendorProfile,
    ]);
    expect(
      [
        'aivres.ast2600.kr6288-x2-a0-r0-00',
        'ami.megarac.generic',
        'cisco.cbmc.ucsc-c240',
        'dell.idrac9.r750',
        'hp.ilo5.dl380',
        'lenovo.xcc3.sr675',
        'supermicro.aspeed.sys-421ge',
      ].map((tag, index) => resolveVendorProfile(tag) === registered[index]),
    ).toEqual([true, true, true, true, true, true, true]);
  });

  it('does not register twice when the registration and handler modules are imported again', async () => {
    const before = registeredProfiles();
    await import('../vendor/base/register-brands.js');
    await import('../vendor/base/bios.js');
    await import('../vendor/base/discovery.js');
    await import('../vendor/base/boot.js');
    await import('../vendor/base/power.js');
    await import('../vendor/base/tee.js');
    await import('../vendor/supermicro/index.js');
    const after = registeredProfiles();

    expect(after).toHaveLength(7);
    expect(after.map((profile, index) => profile === before[index])).toEqual([
      true,
      true,
      true,
      true,
      true,
      true,
      true,
    ]);
  });
});
