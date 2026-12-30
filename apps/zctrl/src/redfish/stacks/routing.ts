import type { RedfishIdentity } from '@repo/redfish-identity';
import { BMC_STACK_IDS, type BmcStackId } from '@repo/utils';

import { AIVRES_OPENBMC_TAG } from '../vendor/aivres/index.js';
import { resolveVendorProfile } from '../vendor/base/registry.js';
import type { BaseVendorProfile } from '../vendor/base/vendor-profile.js';
import type { BmcStackTable } from './bmc-stack-definition.types.js';

export type StackDivergence = {
  readonly resolvedStack: BmcStackId;
  readonly routingStack: BmcStackId;
  readonly legacyProfile: string;
  readonly tag: string;
};

export type RoutedIdentity = RedfishIdentity & {
  readonly routingStack: BmcStackId;
  readonly legacyTag: string;
  readonly divergence: StackDivergence | null;
};

// stacks that share one legacy profile are told apart by today's tag, first match wins
const SHARED_PROFILE_ROUTES: readonly { readonly stack: BmcStackId; readonly tag: RegExp }[] = [
  { stack: 'aivres-openbmc', tag: AIVRES_OPENBMC_TAG },
  { stack: 'aivres-ast2600', tag: /^aivres\./ },
  { stack: 'supermicro', tag: /^supermicro\./ },
];

export function legacyStackFor(stacks: BmcStackTable, legacyProfile: BaseVendorProfile, tag: string): BmcStackId {
  const owners = BMC_STACK_IDS.filter((stack) => stacks[stack].profile() === legacyProfile);
  const [only] = owners;
  if (only !== undefined && owners.length === 1) return only;
  return SHARED_PROFILE_ROUTES.find((route) => owners.includes(route.stack) && route.tag.test(tag))?.stack ?? 'unknown';
}

export function routeIdentity(stacks: BmcStackTable, identity: RedfishIdentity, tag: string): RoutedIdentity {
  const legacyProfile = resolveVendorProfile(tag);
  if (stacks[identity.resolvedStack].profile() === legacyProfile) {
    return { ...identity, routingStack: identity.resolvedStack, legacyTag: tag, divergence: null };
  }
  const routingStack = legacyStackFor(stacks, legacyProfile, tag);
  return {
    ...identity,
    routingStack,
    legacyTag: tag,
    divergence: {
      resolvedStack: identity.resolvedStack,
      routingStack,
      legacyProfile: legacyProfile.constructor.name,
      tag,
    },
  };
}
