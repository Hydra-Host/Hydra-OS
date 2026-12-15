// Brand registration is an import-time side effect: any handler that resolves vendor
// profiles must import this module, or unregistered brands silently resolve to the default.

import { AivresVendorProfile } from '../aivres/index.js';
import { AmiVendorProfile } from '../ami/index.js';
import { CiscoVendorProfile } from '../cisco/index.js';
import { DellVendorProfile } from '../dell/index.js';
import { HpVendorProfile } from '../hpe/index.js';
import { LenovoVendorProfile } from '../lenovo/index.js';
import { SupermicroVendorProfile } from '../supermicro/index.js';
import { registerVendorProfile } from './registry.js';
import type { BaseVendorProfile } from './vendor-profile.js';

// List order is match priority: the first registered `tagPattern` match wins.
const BRAND_VENDOR_PROFILES: readonly BaseVendorProfile[] = [
  new AivresVendorProfile(),
  new AmiVendorProfile(),
  new CiscoVendorProfile(),
  new DellVendorProfile(),
  new HpVendorProfile(),
  new LenovoVendorProfile(),
  new SupermicroVendorProfile(),
];

for (const profile of BRAND_VENDOR_PROFILES) {
  registerVendorProfile(profile);
}
