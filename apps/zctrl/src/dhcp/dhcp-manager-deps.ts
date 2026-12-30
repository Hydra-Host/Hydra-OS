import * as dgram from 'node:dgram';

import { isDeviceNetworkSource } from '../common/device-network-source.js';
import { getLeaderService } from '../leader-election/leader-election.service.js';
import { type NetworkInterface, selfInterfaces, selfPrimary } from '../zctrl-network/self-network.js';

import { DEFAULT_LEADER_TTL_SECONDS, defaultLogger, readSysIfindex } from './dhcp-manager-helpers.js';
import type { DhcpServerDeps } from './dhcp-manager-types.js';
import { type NativeSocketResult, tryCreateNativeSocket } from './l2/packet-socket.js';

type Defaulted<K extends keyof DhcpServerDeps> = { [P in K]-?: NonNullable<DhcpServerDeps[P]> };
type Nullable<K extends keyof DhcpServerDeps> = { [P in K]-?: NonNullable<DhcpServerDeps[P]> | null };

export type DhcpManagerDeps = Defaulted<
  | 'resolvePrimary'
  | 'resolveInterfaces'
  | 'createSocket'
  | 'createReplySocket'
  | 'createPacketSocket'
  | 'resolveIfindex'
  | 'isLeader'
  | 'claimLeadershipIfVacant'
  | 'logger'
  | 'leaderTtlSeconds'
  | 'resolvePeerDnsIp'
  | 'resolvePeerServerIds'
  | 'acceptSource'
> &
  Nullable<'readAtoms' | 'readZoneOps' | 'publishAtomServedIps' | 'onStop'> &
  Pick<DhcpServerDeps, 'now' | 'leaseStore'> & { nowMs: () => number };

export function resolveDhcpManagerDeps(deps: DhcpServerDeps): DhcpManagerDeps {
  return {
    resolvePrimary: deps.resolvePrimary ?? selfPrimary,
    // ALL host interfaces — the atom mapper's CIDR match is the real filter; a name heuristic
    // (e.g. excluding br-*) would false-positive on data-plane bridges like br-brokkr.
    resolveInterfaces: deps.resolveInterfaces ?? ((): NetworkInterface[] => selfInterfaces()),
    createSocket: deps.createSocket ?? ((): dgram.Socket => dgram.createSocket({ type: 'udp4', reuseAddr: true })),
    createReplySocket:
      deps.createReplySocket ?? ((): dgram.Socket => dgram.createSocket({ type: 'udp4', reuseAddr: true })),
    createPacketSocket:
      deps.createPacketSocket ?? ((ifname: string): NativeSocketResult => tryCreateNativeSocket(ifname)),
    // An injected socket factory owns its ifindex space, so /sys is only the native factory's default.
    resolveIfindex:
      deps.resolveIfindex ?? (deps.createPacketSocket === undefined ? readSysIfindex : (): number | null => null),
    isLeader: deps.isLeader ?? ((): boolean => getLeaderService()?.isLeader ?? false),
    claimLeadershipIfVacant:
      deps.claimLeadershipIfVacant ??
      (async (): Promise<boolean> => (await getLeaderService()?.tryClaimLeadershipIfVacant()) ?? false),
    logger: deps.logger ?? defaultLogger(),
    now: deps.now,
    nowMs: deps.now ?? ((): number => Date.now()),
    leaderTtlSeconds: deps.leaderTtlSeconds ?? DEFAULT_LEADER_TTL_SECONDS,
    leaseStore: deps.leaseStore,
    resolvePeerDnsIp: deps.resolvePeerDnsIp ?? (async (): Promise<string | null> => null),
    resolvePeerServerIds: deps.resolvePeerServerIds ?? (async (): Promise<Set<string>> => new Set()),
    acceptSource: deps.acceptSource ?? ((address: string): boolean => isDeviceNetworkSource(address, [])),
    readAtoms: deps.readAtoms ?? null,
    readZoneOps: deps.readZoneOps ?? null,
    publishAtomServedIps: deps.publishAtomServedIps ?? null,
    onStop: deps.onStop ?? null,
  };
}
