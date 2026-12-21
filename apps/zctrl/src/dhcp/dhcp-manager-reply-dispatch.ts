import type { Socket } from 'node:dgram';

import { getErrorMessage } from '../common/error-utils.js';

import { DHCP_SERVER_PORT, LIMITED_BROADCAST, type ReplyTarget, sendReply } from './broadcast-socket.js';
import { ZERO_IP } from './dhcp-manager-helpers.js';
import type { DhcpLogger } from './dhcp-manager-types.js';
import type { PacketSocketEntry } from './dhcp-packet-sockets.js';
import type { DhcpReply } from './dhcp-server.js';
import { BROADCAST_MAC, buildFrame, ipToBuffer } from './l2/frame.js';
import type { ReplyTransport } from './l2/reply-routing.js';
import type { DhcpMessage } from './protocol.js';
import type { ReplySocketSet } from './reply-sockets.js';

// Live views of DhcpServerService state, read at send time so a rebind or reply-socket refresh is seen.
export interface DhcpReplyDispatchHost {
  readonly logger: DhcpLogger;
  serverId(): string;
  listenSocket(): Socket | null;
  replySockets(): ReplySocketSet | null;
  packetSocket(ifname: string): PacketSocketEntry | undefined;
  resolveLocalMac(ifname: string): Buffer;
}

export class DhcpReplyDispatcher {
  constructor(private readonly host: DhcpReplyDispatchHost) {}

  dispatchReply(
    route: ReplyTransport,
    result: DhcpReply,
    request: DhcpMessage,
    dgramSocket: Socket | null,
    ingressInfo: { ifindex: number; ifname: string } | null,
    jobId: string,
  ): void {
    switch (route.kind) {
      case 'dgram-unicast':
      case 'dgram-broadcast': {
        const sendSocket = this.selectDgramSendSocket(dgramSocket, route.target, result.yiaddr, result.sourceIp);
        sendReply(sendSocket, result.reply, route.target, (error) => {
          this.host.logger.warn(
            `DHCP send to ${route.target.address}:${route.target.port} failed: ${getErrorMessage(error)}`,
            { jobId },
          );
        });
        break;
      }
      case 'afpacket-unicast': {
        const ps = ingressInfo !== null ? this.host.packetSocket(ingressInfo.ifname) : undefined;
        if (ingressInfo === null || ps === undefined) {
          // Fallback: AF_PACKET socket disappeared between route decision and send — dgram broadcast.
          this.sendDgramBroadcastFallback(dgramSocket, result, jobId);
          break;
        }
        try {
          // L3 source: per-subnet serverId (global as fallback) — a multi-subnet host must reply
          // from the subnet's own interface IP or the client may reject/misroute the reply.
          const srcIp = result.sourceIp || this.host.serverId();
          const frame = buildFrame({
            srcMac: this.host.resolveLocalMac(ingressInfo.ifname),
            dstMac: route.chaddr,
            srcIp: ipToBuffer(srcIp),
            dstIp: ipToBuffer(result.yiaddr !== ZERO_IP ? result.yiaddr : '255.255.255.255'),
            srcPort: DHCP_SERVER_PORT,
            dstPort: 68,
            payload: result.reply,
          });
          ps.socket.send(ps.ifindex, route.chaddr, frame);
        } catch (error) {
          this.host.logger.warn(
            `DHCP AF_PACKET unicast to ${request.chaddr} failed: ${getErrorMessage(error)}; falling back to dgram broadcast`,
            { jobId },
          );
          this.sendDgramBroadcastFallback(dgramSocket, result, jobId);
        }
        break;
      }
      case 'afpacket-broadcast': {
        const ps = ingressInfo !== null ? this.host.packetSocket(ingressInfo.ifname) : undefined;
        if (ingressInfo === null || ps === undefined) {
          this.sendDgramBroadcastFallback(dgramSocket, result, jobId);
          break;
        }
        try {
          const srcIp = result.sourceIp || this.host.serverId();
          const frame = buildFrame({
            srcMac: this.host.resolveLocalMac(ingressInfo.ifname),
            dstMac: BROADCAST_MAC,
            srcIp: ipToBuffer(srcIp),
            dstIp: ipToBuffer('255.255.255.255'),
            srcPort: DHCP_SERVER_PORT,
            dstPort: 68,
            payload: result.reply,
          });
          ps.socket.send(ps.ifindex, BROADCAST_MAC, frame);
        } catch (error) {
          this.host.logger.warn(`DHCP AF_PACKET broadcast failed: ${getErrorMessage(error)}; falling back to dgram`, {
            jobId,
          });
          this.sendDgramBroadcastFallback(dgramSocket, result, jobId);
        }
        break;
      }
    }
  }

  private sendDgramBroadcastFallback(dgramSocket: Socket | null, result: DhcpReply, jobId: string): void {
    const target: ReplyTarget = { address: LIMITED_BROADCAST, port: 68 };
    const sendSocket = this.selectDgramSendSocket(dgramSocket, target, result.yiaddr, result.sourceIp);
    sendReply(sendSocket, result.reply, target, (error) => {
      this.host.logger.warn(`DHCP dgram fallback send failed: ${getErrorMessage(error)}`, { jobId });
    });
  }

  // Broadcast replies use per-interface send sockets, unicast the receive socket; sourceIp is
  // the lookup fallback when yiaddr is 0.0.0.0 (INFORM/NAK) so the right NIC still sends.
  private selectDgramSendSocket(
    received: Socket | null,
    target: ReplyTarget,
    yiaddr: string,
    sourceIp: string,
  ): Socket {
    const fallback = received ?? this.host.listenSocket();
    if (fallback === null) {
      // Should not happen in practice — the socket is bound before any message arrives.
      throw new Error('no dgram socket available for DHCP reply');
    }
    if (target.address !== LIMITED_BROADCAST) {
      return fallback;
    }
    const replySockets = this.host.replySockets();
    if (replySockets === null) {
      return fallback;
    }
    const lookupIp = yiaddr !== ZERO_IP ? yiaddr : sourceIp || this.host.serverId();
    return replySockets.socketFor(lookupIp) ?? fallback;
  }
}
