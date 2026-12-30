import type { IdentityRule } from '@repo/redfish-identity';
import type { BmcStackId } from '@repo/utils';

import type { BaseVendorProfile } from '../vendor/base/vendor-profile.js';

export type ProfileThunk = () => BaseVendorProfile;

// named BmcStackDefinition so a grep never meets the Nest StackModule class in local-lab
export type BmcStackDefinition = {
  readonly profile: ProfileThunk;
  readonly identityRule: IdentityRule;
};

export type BmcStackTable = { readonly [K in BmcStackId]: BmcStackDefinition };
