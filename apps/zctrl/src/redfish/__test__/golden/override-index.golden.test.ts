import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { GoldenBook, goldenDirectory } from '../../../__test__/golden-transcript.js';
import '../../vendor/base/register-brands.js';
import { resolveVendorProfile } from '../../vendor/base/registry.js';
import { BaseVendorProfile, DefaultVendorProfile } from '../../vendor/base/vendor-profile.js';

const book = new GoldenBook(goldenDirectory('override-index'));

const PROFILE_PROBE_TAGS: readonly string[] = [
  'aivres.ast2600.probe',
  'ami.bmc.probe',
  'cisco.cbmc.probe',
  'dell.idrac9.probe',
  'hp.ilo4.probe',
  'lenovo.xcc3.probe',
  'supermicro.aspeed.probe',
  'unmatched.probe.probe',
];

const BRAND_IMPORT = /^import \{ \w+ \} from '\.\.\/([a-z0-9-]+)\/index\.js';$/gm;

function registeredBrandDirs(): string[] {
  const source = readFileSync(resolve(__dirname, '..', '..', 'vendor', 'base', 'register-brands.ts'), 'utf8');
  return [...source.matchAll(BRAND_IMPORT)].map((match) => match[1]);
}

function indexRow(profile: BaseVendorProfile): Record<string, unknown> {
  const base = new DefaultVendorProfile();
  const baseMembers = new Set(Object.getOwnPropertyNames(BaseVendorProfile.prototype));
  const own = Object.getOwnPropertyNames(Object.getPrototypeOf(profile))
    .filter((name) => name !== 'constructor')
    .sort();
  const fields = Object.keys(profile)
    .filter((key) => key !== 'tagPattern' && key !== 'discoveryTagPattern')
    .filter((key) => Reflect.get(profile, key) !== Reflect.get(base, key))
    .sort();
  return {
    profile: profile.constructor.name,
    tagPattern: profile.tagPattern.source,
    discoveryTagPattern: profile.discoveryTagPattern?.source ?? null,
    overrides: own.filter((name) => baseMembers.has(name)),
    additions: own.filter((name) => !baseMembers.has(name)),
    fields: fields.map((key) => ({ key, value: Reflect.get(profile, key) })),
  };
}

afterAll(() => {
  book.finish();
});

describe('vendor profile override index', () => {
  it('probes one tag per brand that register-brands.ts imports, plus the default', () => {
    const brands = registeredBrandDirs();
    const profiles = new Set(PROFILE_PROBE_TAGS.map((tag) => resolveVendorProfile(tag)));

    expect(brands.length).toBeGreaterThan(0);
    expect(profiles.size).toBe(brands.length + 1);
  });

  it('pins the members each registered profile overrides or adds', () => {
    const profiles = [...new Set(PROFILE_PROBE_TAGS.map((tag) => resolveVendorProfile(tag)))];

    expect(profiles.map((profile) => profile.constructor.name)).toEqual([
      'AivresVendorProfile',
      'AmiVendorProfile',
      'CiscoVendorProfile',
      'DellVendorProfile',
      'HpVendorProfile',
      'LenovoVendorProfile',
      'SupermicroVendorProfile',
      'DefaultVendorProfile',
    ]);
    book.check('override-index', { entries: profiles.map(indexRow) });
  });
});
