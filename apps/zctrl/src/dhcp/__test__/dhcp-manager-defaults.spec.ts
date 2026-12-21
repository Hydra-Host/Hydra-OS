// Pins the dependency defaults DhcpServerService falls back to when a dep is not injected, as production does.
// The default sources (leader service, self-network, dgram, AF_PACKET addon, /sys ifindex, logger) are module mocks that record each call.
import { EventEmitter } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DhcpServerService, type DhcpServerDeps } from '../dhcp-manager.service.js';
import { InMemoryPacketSocket, type NativeSocketResult } from '../l2/packet-socket.js';
import { iface, makeAtom, makeRuntimeConfig, type NetworkInterface } from './test-factories.js';

const st = vi.hoisted(() => {
  const lines: string[] = [];
  const world: { leader: 'absent' | 'follower' | 'leader'; interfaces: NetworkInterface[]; liveIfindex: number } = {
    leader: 'follower',
    interfaces: [],
    liveIfindex: 5,
  };
  return { lines, world };
});

vi.mock('../../leader-election/leader-election.service.js', () => ({
  getLeaderService: () => {
    if (st.world.leader === 'absent') {
      st.lines.push('getLeaderService null');
      return null;
    }
    return {
      get isLeader(): boolean {
        st.lines.push(`leader.isLeader ${st.world.leader}`);
        return st.world.leader === 'leader';
      },
      tryClaimLeadershipIfVacant: async (): Promise<boolean> => {
        st.lines.push('leader.tryClaimLeadershipIfVacant');
        st.world.leader = 'leader';
        return true;
      },
    };
  },
}));

vi.mock('../../zctrl-network/self-network.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../zctrl-network/self-network.js')>();
  return {
    ...actual,
    selfInterfaces: (...args: unknown[]): NetworkInterface[] => {
      st.lines.push(`selfInterfaces ${JSON.stringify(args)}`);
      return [...st.world.interfaces];
    },
    selfPrimary: (opts?: { clientFacingOnly?: boolean }, discover?: () => NetworkInterface[]) => {
      st.lines.push(`selfPrimary ${JSON.stringify(opts ?? null)}`);
      return actual.selfPrimary(opts, discover);
    },
  };
});

vi.mock('node:dgram', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:dgram')>();
  return {
    ...actual,
    createSocket: (options: unknown) => {
      st.lines.push(`dgram.createSocket ${JSON.stringify(options)}`);
      return new FakeUdp();
    },
  };
});

vi.mock('../l2/packet-socket.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../l2/packet-socket.js')>();
  return {
    ...actual,
    tryCreateNativeSocket: (ifname: string): NativeSocketResult => {
      st.lines.push(`tryCreateNativeSocket ${ifname}`);
      return { kind: 'ok', socket: new actual.InMemoryPacketSocket(5) };
    },
  };
});

vi.mock('../dhcp-manager-helpers.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../dhcp-manager-helpers.js')>();
  return {
    ...actual,
    readSysIfindex: (ifname: string): number | null => {
      st.lines.push(`readSysIfindex ${ifname}`);
      return st.world.liveIfindex;
    },
  };
});

vi.mock('../../logger/logger.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../logger/logger.service.js')>();
  const sink =
    (level: string) =>
    async (message: string, context?: unknown): Promise<void> => {
      st.lines.push(`log.${level} ${message} ${JSON.stringify(context ?? null)}`);
    };
  return {
    ...actual,
    logDebug: sink('debug'),
    logInfo: sink('info'),
    logWarning: sink('warning'),
    logError: sink('error'),
  };
});

class FakeUdp extends EventEmitter {
  bind(_port: number, _address: string, callback: () => void): this {
    callback();
    return this;
  }
  setBroadcast(): void {}
  send(_msg: Buffer, _port: number, _address: string, callback?: (error: Error | null, bytes: number) => void): void {
    callback?.(null, 0);
  }
  address(): { address: string; family: string; port: number } {
    return { address: '0.0.0.0', family: 'IPv4', port: 0 };
  }
  close(): this {
    return this;
  }
  unref(): this {
    return this;
  }
}

const JOB = 'job-1';
const ETH0 = iface('eth0', '10.0.0.1');
const ATOM = makeAtom({
  subnet: '10.0.0.0/24',
  pools: [{ start: '10.0.0.100', end: '10.0.0.200' }],
  routers: ['10.0.0.1'],
});

function baseDeps(): DhcpServerDeps {
  return {
    config: makeRuntimeConfig({ leaderPollMs: 1000, pruneIntervalMs: 60_000 }),
    readAtoms: async (jobId) => {
      st.lines.push(`readAtoms ${jobId}`);
      return new Map([['p1', ATOM]]);
    },
  };
}

async function tick(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 60; i += 1) await Promise.resolve();
}

describe('DhcpServerService dependency defaults', () => {
  beforeEach(() => {
    st.lines.length = 0;
    st.world.leader = 'follower';
    st.world.interfaces = [ETH0];
    st.world.liveIfindex = 5;
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('uses the self-network, dgram, AF_PACKET, /sys ifindex, leader-service and logger defaults', async () => {
    const svc = new DhcpServerService(baseDeps());
    const started = svc.start(JOB);
    await tick(0);
    st.world.liveIfindex = 6;
    await tick(1000);
    st.lines.push(`health ${JSON.stringify(svc.getStandbyHealth())}`);
    await svc.stop(JOB);
    await started;
    expect(st.lines).toEqual([
      'selfInterfaces []',
      'selfPrimary {"clientFacingOnly":true}',
      'log.info DHCP server-id resolved from primary interface: 10.0.0.1 {"jobId":"job-1"}',
      'log.info DHCP server starting (atoms-only, hot-standby reconcile loop) {"jobId":"job-1"}',
      'selfInterfaces []',
      'selfPrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'selfInterfaces []',
      'log.info DHCP atom hot-swap: rebuilt engine with 1 subnet(s) across 1 interface(s) + 0 relayed {"jobId":"job-1"}',
      'selfInterfaces []',
      'selfPrimary {"clientFacingOnly":true}',
      'dgram.createSocket {"type":"udp4","reuseAddr":true}',
      'log.info DHCP listening on 0.0.0.0:67 (serverId 10.0.0.1) {"jobId":"job-1"}',
      'leader.isLeader follower',
      'leader.tryClaimLeadershipIfVacant',
      'leader.isLeader leader',
      'selfInterfaces []',
      'dgram.createSocket {"type":"udp4","reuseAddr":true}',
      'log.info DHCP reply-socket bound on eth0 10.0.0.1:67 {"jobId":"job-1"}',
      'selfInterfaces []',
      'tryCreateNativeSocket eth0',
      'log.info AF_PACKET DHCP transport active on: eth0 {"jobId":"job-1"}',
      'selfInterfaces []',
      'selfPrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'selfInterfaces []',
      'log.debug DHCP reconcile atom step skipped: unchanged fingerprint {"jobId":"job-1"}',
      'selfInterfaces []',
      'selfPrimary {"clientFacingOnly":true}',
      'leader.isLeader leader',
      'leader.isLeader leader',
      'selfInterfaces []',
      'selfInterfaces []',
      'readSysIfindex eth0',
      'tryCreateNativeSocket eth0',
      'log.info AF_PACKET DHCP transport active on: eth0 {"jobId":"job-1"}',
      'leader.isLeader leader',
      'health {"isLeader":true,"hydrated":true,"answering":true,"pxePortBound":false,"claimFailureCount":0,"lastClaimError":null,"hydrateStalledSince":null,"primaryInterface":{"name":"eth0","ip":"10.0.0.1"}}',
      'log.info DHCP server stopped {"jobId":"job-1"}',
    ]);
  });

  it('skips the /sys ifindex default when the packet-socket factory is injected', async () => {
    st.world.liveIfindex = 9;
    const svc = new DhcpServerService({
      ...baseDeps(),
      createPacketSocket: (ifname): NativeSocketResult => {
        st.lines.push(`injected createPacketSocket ${ifname}`);
        return { kind: 'ok', socket: new InMemoryPacketSocket(5) };
      },
    });
    const started = svc.start(JOB);
    await tick(0);
    await tick(1000);
    await svc.stop(JOB);
    await started;
    expect(st.lines.filter((line) => /PacketSocket|NativeSocket|readSysIfindex/.test(line))).toEqual([
      'injected createPacketSocket eth0',
    ]);
  });

  it('without a leader service it stays a follower, never answers, and has no atom reader', async () => {
    st.world.leader = 'absent';
    const svc = new DhcpServerService({ config: makeRuntimeConfig({ leaderPollMs: 1000 }) });
    const started = svc.start(JOB);
    await tick(0);
    st.lines.push(`health ${JSON.stringify(svc.getStandbyHealth())}`);
    await svc.stop(JOB);
    await started;
    expect(st.lines).toEqual([
      'selfInterfaces []',
      'selfPrimary {"clientFacingOnly":true}',
      'log.info DHCP server-id resolved from primary interface: 10.0.0.1 {"jobId":"job-1"}',
      'log.info DHCP server starting (atoms-only, hot-standby reconcile loop) {"jobId":"job-1"}',
      'selfInterfaces []',
      'selfPrimary {"clientFacingOnly":true}',
      'log.debug DHCP reconcile atom step skipped: no reader {"jobId":"job-1"}',
      'getLeaderService null',
      'getLeaderService null',
      'getLeaderService null',
      'selfInterfaces []',
      'getLeaderService null',
      'health {"isLeader":false,"hydrated":false,"answering":false,"pxePortBound":false,"claimFailureCount":0,"lastClaimError":null,"hydrateStalledSince":null,"primaryInterface":{"name":"eth0","ip":"10.0.0.1"}}',
      'log.info DHCP server stopped {"jobId":"job-1"}',
    ]);
  });
});
