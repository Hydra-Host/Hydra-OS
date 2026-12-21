// Pins the exact advisory-lock strings that the hub, admin-api, the zone controller reconciler and the plugins hash.
import { describe, expect, it } from 'vitest';

import { ipamAllocateIpLockKey } from '../allocator';
import { ipamGatewayLockKey, ipamIpVipLockKey, ipamPrefixIdLockKey, ipamScopeLockKey } from '../lock-keys';

const ORG = '22222222-2222-4222-8222-222222222222';
const VRF = '44444444-4444-4444-8444-444444444444';
const ID = '66666666-6666-4666-8666-666666666666';

describe('ipam advisory-lock keys', () => {
  it.each([
    ['prefix', null, `ipam:prefix:${ORG}:default`],
    ['prefix', VRF, `ipam:prefix:${ORG}:${VRF}`],
    ['ip-address', null, `ipam:ip-address:${ORG}:default`],
    ['ip-address', VRF, `ipam:ip-address:${ORG}:${VRF}`],
    ['vlan', null, `ipam:vlan:${ORG}:default`],
    ['vlan', VRF, `ipam:vlan:${ORG}:${VRF}`],
  ] as const)('scope key of %s in vrf %s is %s', (resource, vrfId, key) => {
    expect(ipamScopeLockKey(resource, ORG, vrfId)).toBe(key);
  });

  it('names the prefix, ip vip, gateway and allocate-ip locks', () => {
    expect(ipamPrefixIdLockKey(ORG, ID)).toBe(`ipam:prefix-id:${ORG}:${ID}`);
    expect(ipamIpVipLockKey(ORG, ID)).toBe(`ipam:ip-vip:${ORG}:${ID}`);
    expect(ipamGatewayLockKey(ORG, null)).toBe(`ipam:gateway:${ORG}:null`);
    expect(ipamGatewayLockKey(ORG, VRF)).toBe(`ipam:gateway:${ORG}:${VRF}`);
    expect(ipamAllocateIpLockKey(ID)).toBe(`ipam-allocate-ip:${ID}`);
  });

  it('keeps the gateway and scope spellings of the no-VRF scope apart', () => {
    expect(ipamGatewayLockKey(ORG, null)).not.toBe(ipamScopeLockKey('prefix', ORG, null));
  });
});
