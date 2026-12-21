export { allocateIpInPrefix, ipamAllocateIpLockKey, ipamAllocatePrefixLockKey } from './allocator';
export { ipamGatewayLockKey, ipamIpVipLockKey, ipamPrefixIdLockKey, ipamScopeLockKey } from './lock-keys';
export type { IpamScopeResource } from './lock-keys';
export type { AllocateIpParams, AllocatedIp, IpStatus, IpamTxClient } from './allocator';
export { Prefix, PrefixStatus } from './models/prefix';
export type { PrefixConfig } from './models/prefix';
