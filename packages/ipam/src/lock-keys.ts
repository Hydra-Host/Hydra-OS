export type IpamScopeResource = 'ip-address' | 'prefix' | 'vlan';

// Acquisition order across keys: scope, then prefix id, then IP. A changed string splits the lock set.

/** One resource kind in one organization and VRF (`null` is the no-VRF scope). */
export const ipamScopeLockKey = (resource: IpamScopeResource, organizationId: string, vrfId: string | null): string =>
  `ipam:${resource}:${organizationId}:${vrfId ?? 'default'}`;

/** Orders a VRF-changing prefix update against a VIP assign: they take different scope keys. */
export const ipamPrefixIdLockKey = (organizationId: string, prefixId: string): string =>
  `ipam:prefix-id:${organizationId}:${prefixId}`;

/** Orders a VIP assign against a VRF change of the same IP; keyed on the IP id so it holds across that change. */
export const ipamIpVipLockKey = (organizationId: string, ipId: string): string =>
  `ipam:ip-vip:${organizationId}:${ipId}`;

/** Gateway writes of one organization and VRF, shared with the presence reconciler; a missing VRF spells `null`. */
export const ipamGatewayLockKey = (organizationId: string, vrfId: string | null): string =>
  `ipam:gateway:${organizationId}:${vrfId ?? 'null'}`;
