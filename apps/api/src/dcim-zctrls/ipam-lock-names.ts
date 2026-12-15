/** Advisory-lock names that other writers of prefixes and gateways must build the same way; a shared fixture pins them. */
export const prefixLockName = (organizationId: string): string => `ipam:prefix:${organizationId}:default`;

export const gatewayLockName = (organizationId: string, vrfId: string | null): string =>
  `ipam:gateway:${organizationId}:${vrfId ?? 'null'}`;
