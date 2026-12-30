import { getErrorMessage } from '../common/error-utils.js';
import { logDebug } from '../logger/logger.service.js';
import type { NetworkInterface } from '../zctrl-network/self-network.js';

import { countSourceDrop } from './dhcp-engine-helpers.js';
import type { DhcpLogger } from './dhcp-manager-types.js';
import { FrameParseError, bufferToIp, bufferToMac, isBroadcastFromOtherMac, parseFrame } from './l2/frame.js';
import type { NativeSocketResult, PacketSocket } from './l2/packet-socket.js';
import { RateLimitedLog } from './rate-limited-log.js';

export interface PacketSocketEntry {
  socket: PacketSocket;
  ifindex: number;
}

// Request handling and reply dispatch only query the set; reconcile and closeAll are the manager's.
export interface PacketSocketView {
  readonly size: number;
  has(ifname: string): boolean;
  get(ifname: string): PacketSocketEntry | undefined;
  coversAll(servedNames: ReadonlySet<string>): boolean;
  localMac(ifname: string): Buffer;
}

export class PacketSocketSet implements PacketSocketView {
  // Keyed by interface name; empty when the AF_PACKET addon is unavailable (non-Linux).
  private readonly byName = new Map<string, PacketSocketEntry>();
  // Set to true once the AF_PACKET addon/capability is confirmed unavailable (host-wide), so the
  // reconcile stops re-probing and re-logging every pass (e.g. addon absent on macOS dev).
  private afpacketDisabled = false;
  private readonly spoofedSourceLog: RateLimitedLog;

  constructor(
    private readonly createPacketSocket: (ifname: string) => NativeSocketResult,
    private readonly resolveIfindex: (ifname: string) => number | null,
    private readonly logger: DhcpLogger,
    private readonly onPayload: (
      ifindex: number,
      ifname: string,
      payload: Buffer,
      jobId: string,
      sourceIp: string,
    ) => void,
    // Must match the pipeline's answer gate (leader and hydrated): a standby forwards every frame unjudged.
    private readonly isServing: () => boolean,
    nowMs: () => number = Date.now,
  ) {
    this.spoofedSourceLog = new RateLimitedLog((message) => this.logger.warn(message, { jobId: '' }), nowMs);
  }

  get size(): number {
    return this.byName.size;
  }

  has(ifname: string): boolean {
    return this.byName.has(ifname);
  }

  get(ifname: string): PacketSocketEntry | undefined {
    return this.byName.get(ifname);
  }

  reconcile(servedNames: ReadonlySet<string>, interfaces: readonly NetworkInterface[], jobId: string): void {
    // Only atom-served NICs get BPF — see servedInterfaceNames (rogue-server risk).
    const served = new Set(interfaces.filter((iface) => servedNames.has(iface.name)).map((iface) => iface.name));

    // Close-de-served runs UNCONDITIONALLY (even when opening is disabled): a de-served NIC
    // must stop receiving/injecting DHCP.
    for (const [name, entry] of this.byName) {
      if (served.has(name)) {
        // A NIC deleted and re-created between ticks keeps its name but not its ifindex; the old
        // fd is bound to the dead index, so close it and let the open loop below reopen it.
        const liveIfindex = this.resolveIfindex(name);
        if (liveIfindex === null || liveIfindex === entry.ifindex) continue;
      }
      try {
        entry.socket.close();
      } catch (error) {
        void logDebug(`AF_PACKET socket close failed on ${name}: ${getErrorMessage(error)}`, { jobId });
      }
      this.byName.delete(name);
    }

    // Opening needs the addon; once it's confirmed unloadable (host-wide) stop trying + re-logging.
    if (this.afpacketDisabled) {
      return;
    }

    // Covers both the initial probe and a hot-swap that adds a subnet on a new NIC.
    const opened: string[] = [];
    for (const iface of interfaces) {
      if (!served.has(iface.name) || this.byName.has(iface.name)) continue;
      const result = this.createPacketSocket(iface.name);
      if (result.kind === 'addon-unavailable') {
        // Host-wide (missing native module / no CAP_NET_RAW) — disable permanently so we
        // don't re-probe + re-log every reconcile.
        if (!this.afpacketDisabled) {
          this.logger.info(`AF_PACKET unavailable (${result.reason}); using dgram-only DHCP transport`, { jobId });
        }
        this.afpacketDisabled = true;
        break;
      }
      if (result.kind === 'nic-error') {
        // Transient NIC-specific error: retry next reconcile — never disable AF_PACKET host-wide.
        this.logger.warn(`AF_PACKET socket failed on ${iface.name}: ${result.nicError}; will retry next reconcile`, {
          jobId,
        });
        continue;
      }
      const ps = result.socket;
      this.byName.set(iface.name, { socket: ps, ifindex: ps.ifindex });

      const ifname = iface.name;
      ps.onFrame((raw) => {
        try {
          const parsed = parseFrame(raw.frame);
          if (this.isServing() && isBroadcastFromOtherMac(parsed)) {
            countSourceDrop('ethernet-source');
            const source = bufferToMac(parsed.srcMac);
            this.spoofedSourceLog.log(
              ifname,
              `DHCP AF_PACKET broadcasts on ${ifname} dropped for an Ethernet source that does not match a 6-byte client hardware address, the latest from ${source}`,
            );
            return;
          }
          this.onPayload(raw.ifindex, ifname, parsed.payload, jobId, bufferToIp(parsed.srcIp));
        } catch (error) {
          if (error instanceof FrameParseError) {
            this.logger.warn(`DHCP AF_PACKET malformed frame on ${ifname}: ${getErrorMessage(error)}`, { jobId });
            return;
          }
          this.logger.warn(`DHCP AF_PACKET error on ${ifname}: ${getErrorMessage(error)}`, { jobId });
        }
      });
      opened.push(ifname);
    }

    if (opened.length > 0) {
      this.logger.info(`AF_PACKET DHCP transport active on: ${opened.join(', ')}`, { jobId });
    }
  }

  // Full coverage = every served NIC has a live AF_PACKET socket, so a dgram broadcast is a
  // duplicate; under partial coverage the uncovered NIC's broadcasts arrive ONLY via dgram.
  coversAll(servedNames: ReadonlySet<string>): boolean {
    if (this.byName.size === 0 || servedNames.size === 0) return false;
    for (const name of servedNames) {
      if (!this.byName.has(name)) return false;
    }
    return true;
  }

  closeAll(): void {
    for (const { socket } of this.byName.values()) {
      try {
        socket.close();
      } catch (error) {
        void logDebug(`AF_PACKET socket close failed during shutdown: ${getErrorMessage(error)}`);
      }
    }
    this.byName.clear();
  }

  /** Resolve the local MAC for an interface from the packet socket's ioctl-cached value. */
  localMac(ifname: string): Buffer {
    const ps = this.byName.get(ifname);
    if (ps === undefined) {
      throw new Error(`resolveLocalMac: no AF_PACKET socket for interface ${ifname}`);
    }
    return ps.socket.ifMac;
  }
}
