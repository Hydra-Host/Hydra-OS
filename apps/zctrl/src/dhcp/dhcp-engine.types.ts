import { logError, logWarning } from '../logger/logger.service.js';
import type { ReplyTarget } from './broadcast-socket.js';
import type { DhcpMode } from './dhcp.config.js';
import type { PxeObserver } from './pxe-decision.js';
import type { Subnet } from './subnet.js';

// Kea shared-network model: subnets grouped on one physical interface; hintless
// broadcast DISCOVERs are allocated across the group.
export interface SharedNetwork {
  interfaceKey: string;
  subnets: Subnet[];
}

/** Ingress signal from AF_PACKET or null for dgram/unicast paths. */
export interface IngressInfo {
  ifindex: number;
  ifname: string;
}

export interface DhcpReply {
  reply: Buffer;
  target: ReplyTarget;
  yiaddr: string;
  /** True when this reply is a DHCPNAK — routing must use broadcast per RFC 2131 §4.3.1. */
  isNak?: boolean;
  // Subnet's own serving-interface IP (opt-54): L3 source for AF_PACKET frames and dgram
  // send-socket selection, so a multi-subnet host replies from the correct interface.
  sourceIp: string;
}

export interface DhcpEngineLogger {
  warn(message: string): void;
  error(message: string): void;
}

export function defaultEngineLogger(): DhcpEngineLogger {
  return {
    warn: (message) => void logWarning(message, { jobId: '' }),
    error: (message) => void logError(message, { jobId: '' }),
  };
}

// Engine state the reply and PXE builders read; built per call, so peerDnsIp is the value current at that call.
export interface EngineReplyContext {
  readonly allSubnets: readonly Subnet[];
  readonly peerDnsIp: string | null;
  readonly observer: PxeObserver;
  readonly mode: DhcpMode;
  readonly noteClientArch: (mac: string, clientArch: number) => void;
}
