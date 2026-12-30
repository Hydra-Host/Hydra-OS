import type * as dgram from 'node:dgram';

import { createDropLogLatch } from '../common/drop-log-latch.js';
import { getErrorMessage } from '../common/error-utils.js';

import { sendReply } from './broadcast-socket.js';
import { countSourceDrop, type SourceDrop } from './dhcp-engine-helpers.js';
import { DEDUP_MAP_CAP, DUP_WINDOW_MS, WILDCARD_ADDRESS, ZERO_IP } from './dhcp-manager-helpers.js';
import { DhcpReplyDispatcher } from './dhcp-manager-reply-dispatch.js';
import type { DhcpLogger } from './dhcp-manager-types.js';
import { DhcpParseError } from './dhcp-options.js';
import type { PacketSocketView } from './dhcp-packet-sockets.js';
import { type DhcpEngine, type DhcpReply, countDroppedStandby } from './dhcp-server.js';
import { macToBuffer } from './l2/frame.js';
import { chooseNakRoute, chooseReplyRoute } from './l2/reply-routing.js';
import { type DhcpMessage, parsePacket } from './protocol.js';
import { RateLimitedLog } from './rate-limited-log.js';
import type { ReplySocketSet } from './reply-sockets.js';

// Live views of DhcpServerService state, read per packet so a hot-swap or leadership change is seen.
export interface DhcpRequestPipelineHost {
  readonly logger: DhcpLogger;
  readonly packetSockets: PacketSocketView;
  engine(): Pick<DhcpEngine, 'handle' | 'screenSource'> | null;
  isLeader(): boolean;
  hydrated(): boolean;
  serverId(): string;
  servedNames(): ReadonlySet<string>;
  nowMs(): number;
  acceptSource(address: string): boolean;
  listenSocket(): dgram.Socket | null;
  replySockets(): ReplySocketSet | null;
}

export class DhcpRequestPipeline {
  // Request identity -> expiry (ms): dedups a broadcast delivered on both the AF_PACKET and
  // dgram paths (see processRequest).
  private readonly recentRequestExpiry = new Map<string, number>();
  private readonly replyDispatcher: DhcpReplyDispatcher;
  private readonly sourceDropLogs = new Map<SourceDrop, RateLimitedLog>();
  private readonly dropLog = createDropLogLatch();

  constructor(private readonly host: DhcpRequestPipelineHost) {
    this.replyDispatcher = new DhcpReplyDispatcher({
      logger: host.logger,
      serverId: () => host.serverId(),
      listenSocket: () => host.listenSocket(),
      replySockets: () => host.replySockets(),
      packetSocket: (ifname) => host.packetSockets.get(ifname),
      resolveLocalMac: (ifname) => host.packetSockets.localMac(ifname),
    });
  }

  // Dgram UDP path: unicast renewals, relayed traffic, and broadcast when AF_PACKET is absent.
  handleMessage(socket: dgram.Socket, msg: Buffer, rinfo: dgram.RemoteInfo, jobId: string, onPxePort: boolean): void {
    // Under full AF_PACKET coverage the dgram copy of a broadcast is a duplicate — drop it
    // here; under partial coverage it may be the only copy (see PacketSocketSet.coversAll).
    if (this.hasFullAfpacketCoverage() && !onPxePort && rinfo.address === WILDCARD_ADDRESS) {
      return;
    }

    if (onPxePort && !this.host.acceptSource(rinfo.address)) {
      this.logDrop(`DHCP dropping PXE request from non-device-network source ${rinfo.address}`, rinfo.address, jobId);
      return;
    }

    let request: DhcpMessage;
    try {
      request = parsePacket(msg);
    } catch (error) {
      if (error instanceof DhcpParseError) {
        this.host.logger.warn(`DHCP malformed packet from ${rinfo.address}: ${getErrorMessage(error)}`, { jobId });
        return;
      }
      this.host.logger.warn(`DHCP packet handling failed: ${getErrorMessage(error)}`, { jobId });
      return;
    }

    // Unicast and relayed requests on :67 follow the :4011 source rule. giaddr is judged by screenSource.
    if (!onPxePort && rinfo.address !== WILDCARD_ADDRESS && !this.host.acceptSource(rinfo.address)) {
      this.logDrop(`DHCP dropping request from non-device-network source ${rinfo.address}`, rinfo.address, jobId);
      return;
    }

    // No IP_PKTINFO on the dgram path — ingress unknown, pass null.
    this.processRequest(request, socket, rinfo, jobId, onPxePort, null, rinfo.address);
  }

  private logDrop(message: string, address: string, jobId: string): void {
    if (this.dropLog.shouldLog(address, this.host.nowMs())) this.host.logger.warn(message, { jobId });
  }

  handleAfpacketFrame(ifindex: number, ifname: string, payload: Buffer, jobId: string, sourceIp: string): void {
    let request: DhcpMessage;
    try {
      request = parsePacket(payload);
    } catch (error) {
      if (error instanceof DhcpParseError) {
        this.host.logger.warn(`DHCP malformed AF_PACKET frame on ${ifname}: ${getErrorMessage(error)}`, { jobId });
        return;
      }
      this.host.logger.warn(`DHCP AF_PACKET handling failed on ${ifname}: ${getErrorMessage(error)}`, { jobId });
      return;
    }

    this.processRequest(request, null, null, jobId, false, { ifindex, ifname }, sourceIp);
  }

  private logSourceDrop(reason: SourceDrop, request: DhcpMessage, sourceIp: string | null): void {
    const source = sourceIp ?? 'unknown';
    const detail = {
      'relay-not-configured': `giaddr ${request.giaddr} from source ${source} is not a configured relay agent address`,
      'relay-source-mismatch': `source ${source} is not the relay agent giaddr ${request.giaddr}`,
      'source-outside-served': `source ${source} is outside every served subnet`,
      'unexpected-ciaddr': `ciaddr ${request.ciaddr} is set on a request for a new address`,
    }[reason];
    countSourceDrop(reason);
    let log = this.sourceDropLogs.get(reason);
    if (log === undefined) {
      log = new RateLimitedLog(
        (message) => this.host.logger.warn(message, { jobId: '' }),
        () => this.host.nowMs(),
      );
      this.sourceDropLogs.set(reason, log);
    }
    log.log(source, `DHCP packet from ${request.chaddr} dropped: ${detail}`);
  }

  private hasFullAfpacketCoverage(): boolean {
    return this.host.packetSockets.coversAll(this.host.servedNames());
  }

  private processRequest(
    request: DhcpMessage,
    dgramSocket: dgram.Socket | null,
    rinfo: dgram.RemoteInfo | null,
    jobId: string,
    onPxePort: boolean,
    ingressInfo: { ifindex: number; ifname: string } | null,
    sourceIp: string | null,
  ): void {
    const engine = this.host.engine();
    if (engine === null) return;

    // Sole answer gate (NOT writesEnabled, which only guards lease writes) — this is what
    // makes a standby drop packets.
    if (!this.host.isLeader() || !this.host.hydrated()) {
      countDroppedStandby();
      return;
    }

    // Under FULL coverage drop the ingress-less dgram copy of a direct ciaddr==0 request: the L2
    // copy must win the first-copy-wins dedup or groupAllocate flattens subnets; relays/:4011 stay.
    if (
      this.hasFullAfpacketCoverage() &&
      ingressInfo === null &&
      !onPxePort &&
      request.giaddr === ZERO_IP &&
      request.ciaddr === ZERO_IP
    )
      return;

    const dropped = engine.screenSource(request, sourceIp, onPxePort);
    if (dropped !== null) {
      this.logSourceDrop(dropped, request, sourceIp);
      return;
    }

    // A REBINDING REQUEST broadcasts with a non-zero ciaddr source, slipping handleMessage's
    // 0.0.0.0 guard and dual-delivering under AF_PACKET — dedup by identity, first copy wins.
    if (this.host.packetSockets.size > 0 && !onPxePort) {
      const key = `${request.xid}:${request.chaddr}:${request.messageType}:${request.ciaddr}`;
      const nowMs = this.host.nowMs();
      const seenUntil = this.recentRequestExpiry.get(key);
      if (seenUntil !== undefined && seenUntil > nowMs) return;
      this.recentRequestExpiry.set(key, nowMs + DUP_WINDOW_MS);
      if (this.recentRequestExpiry.size > DEDUP_MAP_CAP) {
        for (const [k, exp] of this.recentRequestExpiry) if (exp <= nowMs) this.recentRequestExpiry.delete(k);
      }
    }

    let result: DhcpReply | null;
    try {
      result = engine.handle(request, this.host.serverId(), onPxePort, ingressInfo, sourceIp);
    } catch (error) {
      this.host.logger.warn(`DHCP engine error for ${request.chaddr}: ${getErrorMessage(error)}`, { jobId });
      return;
    }
    if (result === null) return;

    // PXE port replies always go back to the requesting IP via dgram.
    if (onPxePort && dgramSocket !== null && rinfo !== null) {
      const target = { address: rinfo.address, port: rinfo.port };
      sendReply(dgramSocket, result.reply, target, (error) => {
        this.host.logger.warn(`DHCP send to ${target.address}:${target.port} failed: ${getErrorMessage(error)}`, {
          jobId,
        });
      });
      return;
    }

    // NAKs broadcast per RFC 2131 §4.3.1 (unless relayed). AF_PACKET send only when THIS
    // ingress NIC has a live socket — a failed NIC falls back to dgram.
    const afpacket = ingressInfo !== null && this.host.packetSockets.has(ingressInfo.ifname);
    const chaddrBuf = macToBuffer(request.chaddr);
    const route =
      result.isNak === true
        ? chooseNakRoute({ giaddr: request.giaddr, afpacketAvailable: afpacket })
        : chooseReplyRoute({
            giaddr: request.giaddr,
            ciaddr: request.ciaddr,
            broadcastFlag: request.broadcast,
            yiaddr: result.yiaddr,
            afpacketAvailable: afpacket,
            chaddr: chaddrBuf,
          });

    this.replyDispatcher.dispatchReply(route, result, request, dgramSocket, ingressInfo, jobId);
  }
}
