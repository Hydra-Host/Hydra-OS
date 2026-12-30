import { IDENTITY_RULES } from '@repo/redfish-identity';
import { BMC_STACK_IDS, type BmcStackId } from '@repo/utils';
import { describe, expect, it } from 'vitest';

import { BMC_STACKS, type BmcStackTable } from '../../stacks/index.js';
import { AivresVendorProfile } from '../../vendor/aivres/index.js';
import { AmiVendorProfile } from '../../vendor/ami/index.js';
import { DEFAULT_VENDOR_PROFILE, resolveVendorProfile, type VendorProfileClass } from '../../vendor/base/registry.js';
import { CiscoVendorProfile } from '../../vendor/cisco/index.js';
import { DellVendorProfile } from '../../vendor/dell/index.js';
import { HpVendorProfile } from '../../vendor/hpe/index.js';
import { LenovoVendorProfile } from '../../vendor/lenovo/index.js';
import { SupermicroVendorProfile } from '../../vendor/supermicro/index.js';

describe('BMC_STACKS', () => {
  it.each([...BMC_STACK_IDS])('defines a profile and an identity rule for %s', (stack) => {
    expect(BMC_STACKS[stack]).toBeDefined();
    expect(typeof BMC_STACKS[stack].profile).toBe('function');
    expect(BMC_STACKS[stack].profile()).toBeDefined();
    expect(BMC_STACKS[stack].identityRule).toBe(IDENTITY_RULES[stack]);
  });

  it.for<{ readonly stack: BmcStackId; readonly profileClass: VendorProfileClass }>([
    { stack: 'idrac9', profileClass: DellVendorProfile },
    { stack: 'xcc2', profileClass: LenovoVendorProfile },
    { stack: 'ilo4', profileClass: HpVendorProfile },
    { stack: 'cisco-cbmc', profileClass: CiscoVendorProfile },
    { stack: 'supermicro', profileClass: SupermicroVendorProfile },
    { stack: 'supermicro-openbmc', profileClass: SupermicroVendorProfile },
    { stack: 'ami-megarac', profileClass: AmiVendorProfile },
    { stack: 'aivres-ast2600', profileClass: AivresVendorProfile },
    { stack: 'aivres-openbmc', profileClass: AivresVendorProfile },
  ])('$stack keeps the profile class today routes it to', ({ stack, profileClass }) => {
    expect(BMC_STACKS[stack].profile()).toBeInstanceOf(profileClass);
  });

  it('routes unknown to the default profile', () => {
    expect(BMC_STACKS.unknown.profile()).toBe(DEFAULT_VENDOR_PROFILE);
  });

  it.each([
    'aivres.ast2600.kr6288-x2-a0-r0-00',
    'ami.bmc.38810600',
    'cisco.cbmc.cai-845a-m8',
    'dell.idrac9.r760xa',
    'hp.ilo4.dl360',
    'lenovo.xcc3.sr675',
    'supermicro.aspeed.sys-421ge-nbrt',
    'gigabyte..',
  ])('returns the same instance that tag routing returns for %s', (tag) => {
    const owners = BMC_STACK_IDS.filter((stack) => BMC_STACKS[stack].profile() === resolveVendorProfile(tag));

    expect(owners.length).toBeGreaterThan(0);
  });

  it('rejects a table that leaves out a stack at compile time', () => {
    const partial = { idrac9: BMC_STACKS.idrac9 };
    // @ts-expect-error a stack table must name every BmcStackId
    const table: BmcStackTable = partial;

    expect(Object.keys(table)).toEqual(['idrac9']);
  });
});
