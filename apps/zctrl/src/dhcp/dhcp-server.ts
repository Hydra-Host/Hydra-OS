import { BOOT_CODE, BOOT_CODES } from '@repo/utils';
import { isLegacyBiosArch, latchMacWarning } from './dhcp-boot-defaults.js';
import { MESSAGE_TYPE_NAMES, ZERO_IP, dhcpMessages, optionIp, requestedIpHint } from './dhcp-engine-helpers.js';
import { DhcpLeaseLedger, seedDeclines } from './dhcp-engine-leases.js';
import { handleProxy, handlePxePort, isPxeRequest, pxeMode } from './dhcp-engine-pxe.js';
import { buildOfferOrAck, informReply, nakReply } from './dhcp-engine-replies.js';
import {
  anySubnetServesPxeBoot,
  isOwnServerId,
  selectSubnetFor,
  subnetMode,
  subnetServerId,
} from './dhcp-engine-subnets.js';
import {
  type DhcpEngineLogger,
  type DhcpReply,
  type EngineReplyContext,
  type IngressInfo,
  type SharedNetwork,
  defaultEngineLogger,
} from './dhcp-engine.types.js';
import {
  DHCPACK,
  DHCPDECLINE,
  DHCPDISCOVER,
  DHCPINFORM,
  DHCPOFFER,
  DHCPRELEASE,
  DHCPREQUEST,
  OPT_REQUESTED_IP,
  OPT_SERVER_ID,
} from './dhcp-options.js';
import type { DhcpMode } from './dhcp.config.js';
import { parseClientHostname } from './hostname.js';
import { InMemoryLeaseStore } from './lease-store/in-memory-lease-store.js';
import type { LeaseStore } from './lease-store/lease-store.js';
import type { DhcpMessage } from './protocol.js';
import { NOOP_PXE_OBSERVER, type PxeObserver } from './pxe-decision.js';
import { Subnet, type SubnetConfig, type SubnetLease } from './subnet.js';

export { countDroppedStandby } from './dhcp-engine-helpers.js';
export type { DhcpEngineLogger, DhcpReply, IngressInfo, SharedNetwork } from './dhcp-engine.types.js';

export class DhcpEngine {
  private readonly sharedNetworks: SharedNetwork[];
  /** Subnets not bound to an interface (matched by giaddr for relayed traffic). */
  private readonly relayedSubnets: Subnet[];
  private readonly allSubnets: Subnet[];

  private readonly ledger: DhcpLeaseLedger;

  private peerDnsIp: string | null = null;

  private readonly legacyBiosWarnedMacs = new Set<string>();

  // Ephemeral: the free address found during the last groupAllocate call, consumed
  // once by onDiscover so selectAddress can skip a redundant nextFreePoolAddress scan.
  private lastGroupAllocFreeAddr: string | null = null;

  readonly mode: DhcpMode;

  private peerServerIds: ReadonlySet<string> = new Set();

  private constructor(
    mode: DhcpMode,
    sharedNetworks: SharedNetwork[],
    relayedSubnets: Subnet[],
    allSubnets: Subnet[],
    now: () => number = () => Date.now() / 1000,
    leaseStore: LeaseStore = new InMemoryLeaseStore(),
    private readonly logger: DhcpEngineLogger = defaultEngineLogger(),
    private readonly observer: PxeObserver = NOOP_PXE_OBSERVER,
  ) {
    this.mode = mode;
    this.sharedNetworks = sharedNetworks;
    this.relayedSubnets = relayedSubnets;
    this.allSubnets = allSubnets;
    this.ledger = new DhcpLeaseLedger(now, leaseStore, logger, allSubnets);
  }

  // `mode` is the engine-level fallback for subnets without a per-subnet mode.
  static fromSubnets(
    opts: {
      mode: DhcpMode;
      networks: { interfaceKey: string; subnets: SubnetConfig[] }[];
      relayed?: SubnetConfig[];
    },
    now: () => number = () => Date.now() / 1000,
    leaseStore: LeaseStore = new InMemoryLeaseStore(),
    logger: DhcpEngineLogger = defaultEngineLogger(),
    observer: PxeObserver = NOOP_PXE_OBSERVER,
  ): DhcpEngine {
    const subnetLogger = { warn: (m: string) => logger.warn(m) };
    const all: Subnet[] = [];

    const sharedNetworks: SharedNetwork[] = opts.networks.map((net) => {
      const subnets = net.subnets.map((sc) => {
        const s = new Subnet(sc, now, subnetLogger);
        all.push(s);
        return s;
      });
      return { interfaceKey: net.interfaceKey, subnets };
    });

    const relayed = (opts.relayed ?? []).map((sc) => {
      const s = new Subnet(sc, now, subnetLogger);
      all.push(s);
      return s;
    });

    return new DhcpEngine(opts.mode, sharedNetworks, relayed, all, now, leaseStore, logger, observer);
  }

  leases(): SubnetLease[] {
    return this.allSubnets.flatMap((s) => s.leases());
  }

  /** Expose all subnets (for testing/inspection). */
  getSubnets(): readonly Subnet[] {
    return this.allSubnets;
  }

  setWritesEnabled(enabled: boolean): void {
    this.ledger.setWritesEnabled(enabled);
  }

  setPeerDnsIp(ip: string | null): void {
    this.peerDnsIp = ip;
  }

  getPeerDnsIp(): string | null {
    return this.peerDnsIp;
  }

  setPeerServerIds(ids: ReadonlySet<string>): void {
    this.peerServerIds = ids;
  }

  getPeerServerIds(): ReadonlySet<string> {
    return this.peerServerIds;
  }

  seedDeclinesFrom(previous: DhcpEngine): void {
    seedDeclines(previous.getSubnets(), this.allSubnets);
  }

  private isKnownPeerServerId(opt54: string): boolean {
    return this.peerServerIds.has(opt54);
  }

  resetLeaseState(): void {
    this.ledger.resetLeaseState();
  }

  hydrate(): Promise<boolean> {
    return this.ledger.hydrate();
  }

  pruneLeases(): Promise<void> {
    return this.ledger.pruneLeases();
  }

  private effectiveServerId(subnet: Subnet, serverId: string): string {
    return subnetServerId(subnet, serverId);
  }

  servesPxeBoot(): boolean {
    return anySubnetServesPxeBoot(this.allSubnets, this.mode);
  }

  handle(request: DhcpMessage, serverId: string, onPxePort = false, ingress?: IngressInfo | null): DhcpReply | null {
    const messageTypeName = request.messageType !== null ? MESSAGE_TYPE_NAMES.get(request.messageType) : undefined;
    if (messageTypeName !== undefined) dhcpMessages.add(1, { type: messageTypeName });
    if (onPxePort) {
      return handlePxePort(this.replyContext(), request, serverId, () => this.selectSubnet(request, ingress ?? null));
    }

    // Select the subnet first so PROXY-vs-AUTHORITATIVE dispatches on the SELECTED subnet's
    // mode (ingress resolves fresh DISCOVERs too); engine mode is only the no-subnet fallback.
    const selectedSubnet = this.selectSubnet(request, ingress ?? null);
    const effectiveMode = selectedSubnet !== null ? subnetMode(selectedSubnet, this.mode) : this.mode;

    if (effectiveMode === 'PROXY') {
      return handleProxy(this.replyContext(), request, serverId, onPxePort, selectedSubnet);
    }
    switch (request.messageType) {
      case DHCPDISCOVER:
        return this.onDiscover(request, serverId, selectedSubnet);
      case DHCPREQUEST:
        return this.onRequest(request, serverId, ingress ?? null);
      case DHCPINFORM:
        return this.onInform(request, serverId, ingress ?? null);
      case DHCPDECLINE:
        this.onDecline(request, serverId);
        return null;
      case DHCPRELEASE:
        this.onRelease(request, serverId);
        return null;
      default:
        return null;
    }
  }

  selectSubnet(request: DhcpMessage, ingress: IngressInfo | null): Subnet | null {
    const selection = selectSubnetFor(request, ingress, this.allSubnets, this.sharedNetworks);
    // Only the group-allocation path replaces the hint; the other paths leave a pending one for onDiscover.
    if (selection.groupHint !== undefined) this.lastGroupAllocFreeAddr = selection.groupHint;
    return selection.subnet;
  }

  private onDiscover(request: DhcpMessage, serverId: string, preSelected: Subnet | null): DhcpReply | null {
    const subnet = preSelected;
    if (subnet === null) {
      if (isPxeRequest(request)) this.observer.onDecision(request.chaddr, 'no-subnet', pxeMode(null, this.mode));
      return null;
    }
    // Consume-and-clear the address groupAllocate stashed (see lastGroupAllocFreeAddr).
    const poolHint = this.lastGroupAllocFreeAddr;
    this.lastGroupAllocFreeAddr = null;
    const address = subnet.selectAddress(request.chaddr, requestedIpHint(request), poolHint);
    if (address === null) {
      if (isPxeRequest(request)) this.observer.onDecision(request.chaddr, 'no-address', pxeMode(subnet, this.mode));
      return null;
    }
    const granted = this.ledger.commitLease(subnet, request, request.chaddr, address, parseClientHostname(request));
    return buildOfferOrAck(this.replyContext(), request, serverId, DHCPOFFER, address, granted, subnet);
  }

  private onRequest(request: DhcpMessage, serverId: string, ingress: IngressInfo | null): DhcpReply | null {
    const opt54 = optionIp(request, OPT_SERVER_ID);
    const opt50 = optionIp(request, OPT_REQUESTED_IP);

    if (opt50 !== null) {
      if (opt54 !== null) {
        return this.onSelecting(request, serverId, opt54, opt50, ingress);
      }
      return this.onInitReboot(request, serverId, opt50, ingress);
    }
    return this.onRenewing(request, serverId, ingress);
  }

  private onSelecting(
    request: DhcpMessage,
    serverId: string,
    opt54: string,
    opt50: string,
    ingress: IngressInfo | null,
  ): DhcpReply | null {
    if (!isOwnServerId(this.allSubnets, opt54, serverId) && !this.isKnownPeerServerId(opt54)) {
      return null;
    }
    const subnet = this.selectSubnet(request, ingress);
    if (subnet === null) {
      return this.nak(request, serverId);
    }
    const address = subnet.selectAddress(request.chaddr, opt50);
    if (address === null || address !== opt50 || subnet.heldByOther(opt50, request.chaddr)) {
      return this.nak(request, this.effectiveServerId(subnet, serverId));
    }
    const granted = this.ledger.commitLease(subnet, request, request.chaddr, address, parseClientHostname(request));
    return buildOfferOrAck(this.replyContext(), request, serverId, DHCPACK, address, granted, subnet);
  }

  private onInitReboot(
    request: DhcpMessage,
    serverId: string,
    opt50: string,
    ingress: IngressInfo | null,
  ): DhcpReply | null {
    const subnet = this.selectSubnet(request, ingress);
    if (subnet === null) {
      // Wrong subnet — NAK per RFC 2131 §4.3.2.
      return this.nak(request, serverId);
    }
    const sid = this.effectiveServerId(subnet, serverId);
    if (!subnet.manages(opt50, request.chaddr)) {
      return subnet.onSubnet(opt50) ? null : this.nak(request, sid);
    }
    if (!subnet.hasLease(request.chaddr) && !subnet.hasReservation(request.chaddr)) {
      return null;
    }
    if (subnet.heldByOther(opt50, request.chaddr)) {
      return this.nak(request, sid);
    }
    const owned = subnet.selectAddress(request.chaddr, opt50);
    if (owned === opt50) {
      const granted = this.ledger.commitLease(subnet, request, request.chaddr, opt50, parseClientHostname(request));
      return buildOfferOrAck(this.replyContext(), request, serverId, DHCPACK, opt50, granted, subnet);
    }
    return this.nak(request, sid);
  }

  private onRenewing(request: DhcpMessage, serverId: string, ingress: IngressInfo | null): DhcpReply | null {
    const ciaddr = request.ciaddr;
    if (ciaddr === ZERO_IP) {
      return this.nak(request, serverId);
    }

    const subnet = this.selectSubnet(request, ingress);
    if (subnet === null) {
      return this.nak(request, serverId);
    }
    const sid = this.effectiveServerId(subnet, serverId);

    if (!subnet.manages(ciaddr, request.chaddr)) {
      if (subnet.holdsActiveBinding(request.chaddr, ciaddr)) {
        if (subnet.isExcluded(ciaddr) || subnet.isBlocked(ciaddr)) return this.nak(request, sid);
        const renewed = this.ledger.commitLease(subnet, request, request.chaddr, ciaddr, parseClientHostname(request));
        return buildOfferOrAck(this.replyContext(), request, serverId, DHCPACK, ciaddr, renewed, subnet);
      }
      return subnet.onSubnet(ciaddr) ? null : this.nak(request, sid);
    }
    if (subnet.heldByOther(ciaddr, request.chaddr)) {
      return this.nak(request, sid);
    }
    if (subnet.isExcluded(ciaddr) || subnet.isBlocked(ciaddr)) {
      return this.nak(request, sid);
    }
    const granted = this.ledger.commitLease(subnet, request, request.chaddr, ciaddr, parseClientHostname(request));
    return buildOfferOrAck(this.replyContext(), request, serverId, DHCPACK, ciaddr, granted, subnet);
  }

  private onInform(request: DhcpMessage, serverId: string, ingress: IngressInfo | null): DhcpReply | null {
    const subnet = this.selectSubnet(request, ingress) ?? this.allSubnets[0];
    if (subnet === undefined) return null;
    return informReply(this.replyContext(), request, serverId, subnet);
  }

  private onDecline(request: DhcpMessage, serverId: string): void {
    const opt54 = optionIp(request, OPT_SERVER_ID);
    // Accept any of our server-ids: a secondary-subnet client declines with that subnet's
    // opt-54, and gating on the global id alone would never block the address.
    if (opt54 !== null && !isOwnServerId(this.allSubnets, opt54, serverId)) return;
    this.ledger.decline(request.chaddr, optionIp(request, OPT_REQUESTED_IP));
  }

  private onRelease(request: DhcpMessage, serverId: string): void {
    // RELEASE MUST carry opt-54; accept any of our server-ids so a secondary-subnet
    // client's release still clears its lease instead of being ignored.
    const opt54 = optionIp(request, OPT_SERVER_ID);
    if (opt54 === null || !isOwnServerId(this.allSubnets, opt54, serverId)) return;
    this.ledger.release(request.chaddr, request.ciaddr);
  }

  private replyContext(): EngineReplyContext {
    return {
      allSubnets: this.allSubnets,
      peerDnsIp: this.peerDnsIp,
      observer: this.observer,
      mode: this.mode,
      noteClientArch: (mac, clientArch) => this.noteClientArch(mac, clientArch),
    };
  }

  private nak(request: DhcpMessage, serverId: string): DhcpReply {
    return nakReply(request, serverId, this.observer);
  }

  // PXE-101 diagnoses without refusing: the UEFI stem is still offered, and a machine truly in
  // legacy mode fails later at the NBP. Latched per MAC, cleared when that MAC returns as UEFI.
  private noteClientArch(mac: string, clientArch: number): void {
    if (!isLegacyBiosArch(clientArch)) {
      this.legacyBiosWarnedMacs.delete(mac);
      return;
    }
    if (!latchMacWarning(this.legacyBiosWarnedMacs, mac)) return;
    const spec = BOOT_CODES[BOOT_CODE.legacyBiosClient];
    const arch = `0x${clientArch.toString(16).padStart(4, '0')}`;
    const message = `${spec.code} ${spec.title}: ${mac} requested client arch ${arch}. ${spec.remedy}`;
    if (spec.severity === 'error') this.logger.error(message);
    else this.logger.warn(message);
  }

  /** Drop the lease on `ip` from memory and the store. Returns false if nothing held it.
   * Operator revocation, not a protocol event: a later DHCPREQUEST is treated as a new client. */
  revokeLease(ip: string): boolean {
    return this.ledger.revokeLease(ip);
  }
}
