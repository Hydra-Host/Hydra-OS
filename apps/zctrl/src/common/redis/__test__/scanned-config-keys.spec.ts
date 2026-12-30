// Proves each pattern the gated zone controller consumers SCAN matches only keys that move the zone config generation.
import { isScannedConfigKey } from '@repo/utils';
import { describe, expect, it } from 'vitest';

import {
  dhcpConfigScanPattern,
  dhcpLeaseRevokePattern,
  dhcpZoneConfigKey,
  dnsPrefixConfigScanPattern,
  dnsZoneConfigKey,
  vrrpConfigScanPattern,
} from '../hub-wire-keys';

const PREFIX_ID = '33333333-3333-4333-8333-333333333333';

describe('isScannedConfigKey against the zone controller scan patterns', () => {
  it.each([
    ['dhcpConfigScanPattern', dhcpConfigScanPattern(), PREFIX_ID],
    ['dnsPrefixConfigScanPattern', dnsPrefixConfigScanPattern(), PREFIX_ID],
    ['vrrpConfigScanPattern', vrrpConfigScanPattern(), PREFIX_ID],
    ['dhcpLeaseRevokePattern', dhcpLeaseRevokePattern(), '10.0.1.5'],
  ])('accepts a key that %s matches', (_name, pattern, segment) => {
    expect(pattern.split('*')).toHaveLength(2);
    expect(isScannedConfigKey(pattern.replace('*', segment))).toBe(true);
  });

  it.each([
    ['dhcpZoneConfigKey', dhcpZoneConfigKey()],
    ['dnsZoneConfigKey', dnsZoneConfigKey()],
  ])('rejects the zone-global key %s', (_name, key) => {
    expect(isScannedConfigKey(key)).toBe(false);
  });
});
