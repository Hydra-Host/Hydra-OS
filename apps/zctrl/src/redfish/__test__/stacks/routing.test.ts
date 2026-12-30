import type { RedfishIdentity } from '@repo/redfish-identity';
import type { BmcStackId } from '@repo/utils';
import { describe, expect, it } from 'vitest';

import { BMC_STACKS } from '../../stacks/index.js';
import { legacyStackFor, routeIdentity } from '../../stacks/routing.js';
import { resolveVendorProfile } from '../../vendor/base/registry.js';
import { DefaultVendorProfile } from '../../vendor/base/vendor-profile.js';

function identityResolving(stack: BmcStackId): RedfishIdentity {
  return {
    resolvedStack: stack,
    ruleVia: [],
    resolverVersion: 1,
    controllerGeneration: null,
    platformGeneration: { value: 'unknown', source: 'none', raw: null },
    oemFlavor: null,
    cpuVendor: null,
    make: null,
    systemUuid: null,
    raw: {
      serviceRootVendor: null,
      serviceRootProduct: null,
      redfishVersion: null,
      serviceRootOemKeys: [],
      systemManufacturer: null,
      systemModel: null,
      systemSubModel: null,
      chassisModel: null,
      managerModel: null,
      managerOemKeys: [],
      bmcFirmwareVersion: null,
      biosVersion: null,
    },
    warning: null,
  };
}

describe('legacyStackFor', () => {
  it.for([
    { tag: 'aivres.ast2600.kr6288-x2-a0-r0-00', stack: 'aivres-ast2600' },
    { tag: 'aivres.ast2500.kr6288-x2-a0-r0-00', stack: 'aivres-ast2600' },
    { tag: 'aivres.openbmc.kr9288x3', stack: 'aivres-openbmc' },
    { tag: 'ami.openbmc.intel', stack: 'ami-megarac' },
    { tag: 'cisco.cbmc.cai-845a-m8', stack: 'cisco-cbmc' },
    { tag: 'dell.idrac9.xe9680', stack: 'idrac9' },
    { tag: 'hp.ilo4.dl360', stack: 'ilo4' },
    { tag: 'lenovo.xcc3.sr680a', stack: 'xcc2' },
    { tag: 'supermicro.aspeed.superserver', stack: 'supermicro' },
    { tag: 'supermicro.openbmc.r12spd', stack: 'supermicro' },
    { tag: 'lenovo.xcc4.sr680a', stack: 'unknown' },
    { tag: 'dell..xe9680', stack: 'unknown' },
  ])('$tag routes to $stack, whose profile is the one the tag picks', ({ tag, stack }) => {
    const routed = legacyStackFor(BMC_STACKS, resolveVendorProfile(tag), tag);

    expect(routed).toBe(stack);
    expect(BMC_STACKS[routed].profile()).toBe(resolveVendorProfile(tag));
  });

  it('answers unknown for a profile that no stack owns', () => {
    expect(legacyStackFor(BMC_STACKS, new DefaultVendorProfile(), 'supermicro.aspeed.sys-221h')).toBe('unknown');
  });
});

describe('routeIdentity', () => {
  it.for<{
    readonly name: string;
    readonly resolved: BmcStackId;
    readonly tag: string;
    readonly routed: BmcStackId;
    readonly legacyProfile: string | null;
  }>([
    {
      name: 'idrac9 corpus parity',
      resolved: 'idrac9',
      tag: 'dell.idrac9.r760xa',
      routed: 'idrac9',
      legacyProfile: null,
    },
    {
      name: 'supermicro-openbmc keeps the Supermicro profile',
      resolved: 'supermicro-openbmc',
      tag: 'supermicro.openbmc.r12spd',
      routed: 'supermicro-openbmc',
      legacyProfile: null,
    },
    {
      name: 'FRU-blank Aivres board',
      resolved: 'aivres-openbmc',
      tag: 'ami.openbmc.intel',
      routed: 'ami-megarac',
      legacyProfile: 'AmiVendorProfile',
    },
    {
      name: 'Lenovo System.Model V4',
      resolved: 'xcc2',
      tag: 'lenovo.xcc4.sr680a',
      routed: 'unknown',
      legacyProfile: 'DefaultVendorProfile',
    },
    {
      name: 'Lenovo System.Model without a V suffix',
      resolved: 'xcc2',
      tag: 'lenovo..',
      routed: 'unknown',
      legacyProfile: 'DefaultVendorProfile',
    },
    {
      name: 'Dell Manager.Model 17G',
      resolved: 'unknown',
      tag: 'dell..xe9680',
      routed: 'unknown',
      legacyProfile: null,
    },
    {
      name: 'Cisco root without Vendor',
      resolved: 'cisco-cbmc',
      tag: 'ami.bmc.cai-845a-m8',
      routed: 'ami-megarac',
      legacyProfile: 'AmiVendorProfile',
    },
    {
      name: 'Cisco root without Oem.Ami',
      resolved: 'cisco-cbmc',
      tag: 'cisco.cbmc.cai-845a-m8',
      routed: 'cisco-cbmc',
      legacyProfile: null,
    },
    {
      name: 'Aivres Manager.Model ast2500',
      resolved: 'unknown',
      tag: 'aivres.ast2500.kr6288-x2-a0-r0-00',
      routed: 'aivres-ast2600',
      legacyProfile: 'AivresVendorProfile',
    },
    {
      name: 'AMI root with an OEM Vendor',
      resolved: 'ami-megarac',
      tag: 'gigabyte..',
      routed: 'unknown',
      legacyProfile: 'DefaultVendorProfile',
    },
  ])('$name routes $resolved to $routed', ({ resolved, tag, routed, legacyProfile }) => {
    const result = routeIdentity(BMC_STACKS, identityResolving(resolved), tag);

    expect(result.resolvedStack).toBe(resolved);
    expect(result.routingStack).toBe(routed);
    expect(result.legacyTag).toBe(tag);
    expect(BMC_STACKS[result.routingStack].profile()).toBe(resolveVendorProfile(tag));
    expect(result.divergence).toEqual(
      legacyProfile === null ? null : { resolvedStack: resolved, routingStack: routed, legacyProfile, tag },
    );
  });

  it('keeps every resolved identity field', () => {
    const identity: RedfishIdentity = {
      ...identityResolving('xcc2'),
      ruleVia: ['serviceRoot.Vendor=Lenovo'],
      cpuVendor: 'amd',
    };
    const result = routeIdentity(BMC_STACKS, identity, 'lenovo.xcc3.sr675');

    expect(result).toEqual({ ...identity, routingStack: 'xcc2', legacyTag: 'lenovo.xcc3.sr675', divergence: null });
  });
});
