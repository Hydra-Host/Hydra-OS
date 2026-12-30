import type { Socket } from 'node:dgram';

import type { NetworkInterface, selfPrimary } from '../zctrl-network/self-network.js';

import type { DhcpAtomValue, DhcpZoneOpsAtomValue } from './dhcp-atom-value.schema.js';
import type { DhcpRuntimeConfig } from './dhcp.config.js';
import type { NativeSocketResult } from './l2/packet-socket.js';
import type { LeaseStore } from './lease-store/lease-store.js';
import type { ClientLeaseOutcome, PxeDecision, PxeDecisionMode } from './pxe-decision.js';

export interface DhcpLogger {
  info(message: string, context: { jobId: string }): void;
  warn(message: string, context: { jobId: string }): void;
  error(message: string, context: { jobId: string }): void;
}

export interface DhcpPrimaryInterface {
  name: string;
  ip: string;
}

export interface DhcpStandbyHealth {
  isLeader: boolean;
  hydrated: boolean;
  answering: boolean;
  pxePortBound: boolean;
  claimFailureCount: number;
  lastClaimError: string | null;
  hydrateStalledSince: number | null;
  primaryInterface: DhcpPrimaryInterface | null;
}

export interface DhcpServerDeps {
  config: DhcpRuntimeConfig;
  resolvePrimary?: typeof selfPrimary;
  resolveInterfaces?: () => NetworkInterface[];
  createSocket?: () => Socket;
  createReplySocket?: () => Socket;
  /** Inject a PacketSocket factory for testing. Return a NativeSocketResult
   *  discriminating addon-unavailable (permanent) from NIC-specific errors (transient). */
  createPacketSocket?: (ifname: string) => NativeSocketResult;
  /** Live kernel ifindex for an interface name; null when unknown, which skips the stale-socket check. */
  resolveIfindex?: (ifname: string) => number | null;
  isLeader?: () => boolean;
  claimLeadershipIfVacant?: () => Promise<boolean>;
  now?: () => number;
  leaderTtlSeconds?: number;
  logger?: DhcpLogger;
  leaseStore?: LeaseStore;
  resolvePeerDnsIp?: (jobId: string) => Promise<string | null>;
  resolvePeerServerIds?: (jobId: string) => Promise<Set<string>>;
  /** Read DHCP config atoms from Redis. Returns null when unavailable (fail-closed). */
  readAtoms?: (jobId: string) => Promise<ReadonlyMap<string, DhcpAtomValue> | null>;
  /** Read the zone-global runtime-tuning atom. Null = absent/unreadable (keep current tuning). */
  readZoneOps?: (jobId: string) => Promise<DhcpZoneOpsAtomValue | null>;
  /** Called when atom config changes, publishing the set of interface IPs whose
   *  NICs fall inside an atom-configured DHCP subnet (shared with DNS). */
  publishAtomServedIps?: (ips: Array<{ interface: string; ip: string; cidr: string }>, relayedCidrs?: string[]) => void;
  /** Releases composition-owned resources (the atom/lease Redis client) on stop. */
  onStop?: () => Promise<void>;
  /** Admits a :4011 or unicast :67 request by source address; defaults to loopback and private sources; composition also admits the served device networks. */
  acceptSource?: (address: string) => boolean;
  recordPxeDecision?: (mac: string, decision: PxeDecision, mode: PxeDecisionMode, atMs: number) => Promise<void>;
  recordClientLease?: (
    mac: string,
    outcome: ClientLeaseOutcome,
    mode: PxeDecisionMode,
    ip: string,
    atMs: number,
  ) => Promise<void>;
}
