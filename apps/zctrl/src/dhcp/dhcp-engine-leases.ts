import { getErrorMessage } from '../common/error-utils.js';
import { ZERO_IP } from './dhcp-engine-helpers.js';
import { findSubnetByIp } from './dhcp-engine-subnets.js';
import type { DhcpEngineLogger } from './dhcp-engine.types.js';
import { DHCPREQUEST, OPT_LEASE_TIME } from './dhcp-options.js';
import type { LeaseRecord } from './lease-store/lease-record.js';
import type { LeaseStore } from './lease-store/lease-store.js';
import type { DhcpMessage } from './protocol.js';
import type { Subnet } from './subnet.js';

// Hot-swap rebuilds create fresh Subnets, which would drop in-RAM decline backoffs and let a
// just-declined address be re-offered — re-home each blocked IP into every containing subnet.
export function seedDeclines(previous: readonly Subnet[], next: readonly Subnet[]): void {
  for (const oldSubnet of previous) {
    for (const [ip, until] of oldSubnet.blockedUntil) {
      // Every containing subnet, not first match: overlapping/same-CIDR subnets can share a
      // network, and over-blocking duplicates is harmless — none may offer the declined IP.
      for (const newSubnet of next) {
        if (!newSubnet.containsIp(ip)) continue;
        // Keep the furthest-future expiry: sibling subnets can hold divergent expiries for
        // the same IP, and a stale sibling must not shorten fresher protection.
        const existing = newSubnet.blockedUntil.get(ip);
        if (existing === undefined || until > existing) newSubnet.blockedUntil.set(ip, until);
      }
    }
  }
}

/** In-RAM subnet lease state plus its write-through to the lease store. */
export class DhcpLeaseLedger {
  private writesEnabled = true;

  constructor(
    private readonly now: () => number,
    private readonly leaseStore: LeaseStore,
    private readonly logger: DhcpEngineLogger,
    private readonly allSubnets: readonly Subnet[],
  ) {}

  setWritesEnabled(enabled: boolean): void {
    this.writesEnabled = enabled;
  }

  resetLeaseState(): void {
    for (const subnet of this.allSubnets) {
      subnet.resetLeaseState();
    }
  }

  async hydrate(): Promise<boolean> {
    let succeeded = true;
    let live: LeaseRecord[];
    try {
      live = await this.leaseStore.loadAll();
    } catch (error) {
      const notBound = error instanceof Error && error.name === 'DhcpLeaseCacheNotBoundError';
      const cause = notBound
        ? 'lease cache not yet bound (startup ordering)'
        : `lease store error (${getErrorMessage(error)})`;
      this.logger.error(`DHCP lease hydrate failed (${cause}); will NOT answer until hydrate succeeds, retrying`);
      live = [];
      succeeded = false;
    }
    // resetLeaseIndexes (not resetLeaseState) preserves decline backoff.
    for (const subnet of this.allSubnets) {
      subnet.resetLeaseIndexes();
    }
    for (const record of live) {
      let adopted = false;
      for (const subnet of this.allSubnets) {
        if (subnet.adoptLease(record)) {
          adopted = true;
          break;
        }
      }
      if (!adopted) {
        this.logger.warn(`DHCP hydrate: dropping lease ${record.ip} (mac ${record.mac}): not in any subnet`);
      }
    }
    return succeeded;
  }

  async pruneLeases(): Promise<void> {
    if (!this.writesEnabled) return;
    await this.leaseStore.pruneExpired(this.now());
  }

  commitLease(subnet: Subnet, request: DhcpMessage, mac: string, ip: string, hostname?: string | null): number {
    const { wire, expiresAt } = this.leaseTimes(request, mac, ip, subnet);
    if (subnet.heldByOther(ip, mac)) return wire;
    // Evict stale lease in a different subnet so groupAllocate doesn't oscillate.
    const oldSubnet = this.findSubnetForMac(mac);
    if (oldSubnet !== null && oldSubnet !== subnet) {
      this.forget(oldSubnet, mac, null);
    }
    // Drop the reclaimed IP's store record too — hydrate() would otherwise re-insert it.
    const reclaimed = subnet.reclaimPriorIp(mac, ip);
    if (reclaimed !== null) {
      this.writeThrough(() =>
        this.leaseStore.delete({ ip: reclaimed.ip, mac, hostname: null, expiresAt: reclaimed.expiresAt }),
      );
    }
    subnet.commitLease(mac, ip, expiresAt);

    this.writeThrough(() => this.leaseStore.put({ ip, mac, hostname: hostname ?? null, expiresAt }));
    return wire;
  }

  revokeLease(ip: string): boolean {
    for (const subnet of this.allSubnets) {
      const mac = subnet.ipOwner(ip);
      if (mac === undefined) continue;
      this.forget(subnet, mac, null);
      return true;
    }
    return false;
  }

  decline(mac: string, declined: string | null): void {
    const subnet = this.findSubnetForMac(mac) ?? (declined !== null ? findSubnetByIp(this.allSubnets, declined) : null);
    if (subnet === null) return;

    const lease = subnet.leaseFor(mac);
    const target = declined ?? lease?.ip ?? null;
    this.forget(subnet, mac, declined);
    if (target !== null) {
      subnet.block(target);
      this.logger.warn(`DHCP DECLINE from ${mac} for ${target}: address marked not available`);
    }
  }

  release(mac: string, ciaddr: string): void {
    const subnet = this.findSubnetForMac(mac);
    if (subnet === null) return;

    const lease = subnet.leaseFor(mac);
    if (!lease) return;
    if (ciaddr !== ZERO_IP && lease.ip !== ciaddr) {
      return;
    }
    // RFC 2131 §4.3.4: retain the binding for address-stability on re-DISCOVER.
    subnet.commitLease(lease.mac, lease.ip, 0);
    this.writeThrough(() => this.leaseStore.put({ ip: lease.ip, mac: lease.mac, hostname: null, expiresAt: 0 }));
  }

  private leaseTimes(
    request: DhcpMessage,
    mac: string,
    ip: string,
    subnet: Subnet,
  ): { wire: number; expiresAt: number } {
    const max = subnet.config.leaseTtlSeconds;
    const now = this.now();
    const opt = request.options.get(OPT_LEASE_TIME);
    if (opt && opt.length >= 4) {
      const wire = Math.min(Math.max(opt.readUInt32BE(0), 120), max);
      return { wire, expiresAt: Math.floor(now + wire) };
    }
    const prior = subnet.leaseFor(mac);
    // a REQUEST renews in full while the subnet would still assign this address, as Kea does; a
    // re-DISCOVER (RFC 2131 §4.3.1) or a binding the subnet no longer backs keeps its expiry
    const renewsInFull = request.messageType === DHCPREQUEST && subnet.selectAddress(mac, ip) === ip;
    if (!renewsInFull && prior !== undefined && prior.ip === ip && prior.expiresAt > now) {
      const remaining = Math.min(Math.floor(prior.expiresAt - now), max);
      return { wire: Math.max(1, remaining), expiresAt: prior.expiresAt };
    }
    return { wire: max, expiresAt: Math.floor(now + max) };
  }

  private writeThrough(op: () => Promise<void>): void {
    if (!this.writesEnabled) return;
    void op().catch((error) => {
      this.logger.warn(`DHCP lease persistence write failed: ${getErrorMessage(error)}`);
    });
  }

  private forget(subnet: Subnet, mac: string, declinedIp: string | null): void {
    const lease = subnet.forgetMac(mac, declinedIp);
    if (lease) {
      const ip = lease.ip;
      this.writeThrough(() => this.leaseStore.delete({ ip, mac, hostname: null, expiresAt: lease.expiresAt }));
    }
  }

  private findSubnetForMac(mac: string): Subnet | null {
    for (const subnet of this.allSubnets) {
      if (subnet.hasLease(mac)) return subnet;
    }
    return null;
  }
}
