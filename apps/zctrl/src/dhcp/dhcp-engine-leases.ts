import { getErrorMessage } from '../common/error-utils.js';
import type { LeaseRecord } from '../wire/index.js';
import { ZERO_IP } from './dhcp-engine-helpers.js';
import { findSubnetByIp, isRelayOf, isSentFromClientOrRelay } from './dhcp-engine-subnets.js';
import type { DhcpEngineLogger } from './dhcp-engine.types.js';
import { DHCPREQUEST } from './dhcp-options.js';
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

// A lease the old engine committed while the new engine was hydrating is in no snapshot of the store.
export function seedLeases(previous: readonly Subnet[], next: readonly Subnet[]): void {
  for (const oldSubnet of previous) {
    for (const lease of oldSubnet.liveLeases()) {
      const target = findSubnetByIp(next, lease.ip);
      if (target === null || target.heldByOther(lease.ip, lease.mac)) continue;
      const existing = target.leaseFor(lease.mac);
      if (existing !== undefined && existing.ip === lease.ip && existing.expiresAt >= lease.expiresAt) continue;
      target.reclaimPriorIp(lease.mac, lease.ip);
      target.commitLease(lease.mac, lease.ip, lease.expiresAt);
    }
  }
}

// A hot-swap would otherwise drop every offer in flight and offer its address to a second MAC.
export function seedOffers(previous: readonly Subnet[], next: readonly Subnet[]): void {
  for (const oldSubnet of previous) {
    for (const { mac, ip, expiresAt } of oldSubnet.liveOffers()) {
      findSubnetByIp(next, ip)?.adoptOffer(mac, ip, expiresAt);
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

  /** Reserve the offered address in memory. Nothing reaches the lease store until the client's REQUEST is ACKed. */
  holdOffer(subnet: Subnet, request: DhcpMessage, mac: string, ip: string): number {
    const { wire } = this.leaseTimes(request, mac, ip, subnet);
    if (subnet.heldByOther(ip, mac)) return wire;
    if (!subnet.holdsActiveBinding(mac, ip)) subnet.offer(mac, ip);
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

  // Only the MAC that holds the offer or the lease of an address may decline it, and only from
  // 0.0.0.0, from that address, or through a configured relay (the `relayAgentIp` of any served subnet).
  decline(mac: string, declined: string | null, origin: { sourceIp: string | null; giaddr: string }): void {
    const leaseSubnet = this.findSubnetForMac(mac);
    const target = declined ?? leaseSubnet?.leaseFor(mac)?.ip ?? null;
    if (target === null) return;
    // A DISCOVER does not move the lease, so the offer of a MAC can sit in another subnet than its lease.
    const subnet = this.allSubnets.find((s) => s.leaseFor(mac)?.ip === target || s.offeredTo(mac) === target);
    if (subnet === undefined) {
      if (leaseSubnet === null && findSubnetByIp(this.allSubnets, target) === null) return;
      this.logger.warn(`DHCP DECLINE from ${mac} for ${target} ignored: ${mac} holds no offer or lease of it`);
      return;
    }
    const { sourceIp, giaddr } = origin;
    if (!isSentFromClientOrRelay(this.allSubnets, giaddr, sourceIp, target)) {
      this.logger.warn(`DHCP DECLINE from ${mac} for ${target} ignored: sent from ${sourceIp}`);
      return;
    }
    this.forget(subnet, mac, declined);
    subnet.clearOffer(mac);
    subnet.block(target);
    this.logger.warn(`DHCP DECLINE from ${mac} for ${target}: address marked not available`);
  }

  // Accepts the RELEASE only from the lease address itself, or from a configured relay.
  release(mac: string, ciaddr: string, origin: { sourceIp: string | null; giaddr: string }): void {
    const subnet = this.findSubnetForMac(mac);
    if (subnet === null) return;

    const lease = subnet.leaseFor(mac);
    if (!lease) return;
    if (ciaddr !== ZERO_IP && lease.ip !== ciaddr) {
      return;
    }
    const { sourceIp, giaddr } = origin;
    if (sourceIp === null || !(sourceIp === lease.ip || isRelayOf(this.allSubnets, giaddr, sourceIp))) {
      this.logger.warn(`DHCP RELEASE of ${lease.ip} for ${mac} ignored: sent from ${sourceIp ?? 'unknown source'}`);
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
