import { IDENTITY_RULES } from '@repo/redfish-identity';

import { AivresVendorProfile } from '../vendor/aivres/index.js';
import { AmiVendorProfile } from '../vendor/ami/index.js';
import { DEFAULT_VENDOR_PROFILE, vendorProfileOf } from '../vendor/base/registry.js';
import { CiscoVendorProfile } from '../vendor/cisco/index.js';
import { DellVendorProfile } from '../vendor/dell/index.js';
import { HpVendorProfile } from '../vendor/hpe/index.js';
import { LenovoVendorProfile } from '../vendor/lenovo/index.js';
import { SupermicroVendorProfile } from '../vendor/supermicro/index.js';
import type { BmcStackTable, ProfileThunk } from './bmc-stack-definition.types.js';

export type { BmcStackDefinition, BmcStackTable, ProfileThunk } from './bmc-stack-definition.types.js';

const aivres: ProfileThunk = () => vendorProfileOf(AivresVendorProfile);
const ami: ProfileThunk = () => vendorProfileOf(AmiVendorProfile);
const cisco: ProfileThunk = () => vendorProfileOf(CiscoVendorProfile);
const dell: ProfileThunk = () => vendorProfileOf(DellVendorProfile);
const hp: ProfileThunk = () => vendorProfileOf(HpVendorProfile);
const lenovo: ProfileThunk = () => vendorProfileOf(LenovoVendorProfile);
const supermicro: ProfileThunk = () => vendorProfileOf(SupermicroVendorProfile);
const fallback: ProfileThunk = () => DEFAULT_VENDOR_PROFILE;

// profile is the profile today's tag routing picks for the stack, so routing.ts can prove parity
export const BMC_STACKS: BmcStackTable = {
  idrac9: { profile: dell, identityRule: IDENTITY_RULES.idrac9 },
  xcc2: { profile: lenovo, identityRule: IDENTITY_RULES.xcc2 },
  ilo4: { profile: hp, identityRule: IDENTITY_RULES.ilo4 },
  'cisco-cbmc': { profile: cisco, identityRule: IDENTITY_RULES['cisco-cbmc'] },
  supermicro: { profile: supermicro, identityRule: IDENTITY_RULES.supermicro },
  'supermicro-openbmc': { profile: supermicro, identityRule: IDENTITY_RULES['supermicro-openbmc'] },
  'ami-megarac': { profile: ami, identityRule: IDENTITY_RULES['ami-megarac'] },
  'aivres-ast2600': { profile: aivres, identityRule: IDENTITY_RULES['aivres-ast2600'] },
  'aivres-openbmc': { profile: aivres, identityRule: IDENTITY_RULES['aivres-openbmc'] },
  unknown: { profile: fallback, identityRule: IDENTITY_RULES.unknown },
};
