import { vectorOf, type IdentityVector } from '@repo/redfish-identity/testing';

import { sampleKey, type CorpusStack } from './stacks.js';

export function vectorFor(entry: CorpusStack): IdentityVector {
  return vectorOf(sampleKey(entry));
}

export function bmcStackKey(entry: CorpusStack): string {
  return entry.fixture.split('__')[0] ?? entry.fixture;
}
