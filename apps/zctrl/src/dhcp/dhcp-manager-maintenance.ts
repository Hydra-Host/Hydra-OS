import { getErrorMessage } from '../common/error-utils.js';

import type { DhcpLogger } from './dhcp-manager-types.js';
import type { DhcpEngine } from './dhcp-server.js';
import type { LeaseStore } from './lease-store/lease-store.js';

/** Apply operator lease revocations the hub queued in Redis.
 * Leader-only: it holds the lease in memory, and draining on a follower would lose the marker. */
export async function drainLeaseRevocations(
  leaseStore: LeaseStore | undefined,
  engine: Pick<DhcpEngine, 'revokeLease'>,
  logger: DhcpLogger,
  jobId: string,
): Promise<void> {
  if (leaseStore === undefined) return;
  let ips: string[];
  try {
    ips = await leaseStore.takeRevocations();
  } catch (error) {
    logger.warn(`DHCP revocation drain failed: ${getErrorMessage(error)}`, { jobId });
    return;
  }
  for (const ip of ips) {
    const dropped = engine.revokeLease(ip);
    logger.info(
      dropped
        ? `DHCP lease ${ip} revoked by operator request`
        : `DHCP lease ${ip} revocation requested but no lease was held`,
      { jobId },
    );
  }
}

export async function refreshPeerDnsIp(
  engine: Pick<DhcpEngine, 'setPeerDnsIp'>,
  resolvePeerDnsIp: (jobId: string) => Promise<string | null>,
  logger: DhcpLogger,
  jobId: string,
): Promise<void> {
  try {
    engine.setPeerDnsIp(await resolvePeerDnsIp(jobId));
  } catch (error) {
    logger.warn(`DHCP peer-DNS-IP refresh failed: ${getErrorMessage(error)}`, { jobId });
  }
}

export async function refreshPeerServerIds(
  engine: Pick<DhcpEngine, 'setPeerServerIds'>,
  resolvePeerServerIds: (jobId: string) => Promise<Set<string>>,
  logger: DhcpLogger,
  jobId: string,
): Promise<void> {
  try {
    engine.setPeerServerIds(await resolvePeerServerIds(jobId));
  } catch (error) {
    logger.warn(`DHCP peer-server-id refresh failed: ${getErrorMessage(error)}`, { jobId });
  }
}
