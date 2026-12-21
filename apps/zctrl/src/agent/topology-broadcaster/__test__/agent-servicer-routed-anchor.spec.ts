import { describe, expect, it, vi, type Mock } from 'vitest';

import {
  AgentServicer,
  ConnectionRegistry,
  NO_BOOT_BINDING,
  Readiness,
  buildEndpoints,
  type AgentRegistrationRequest,
  type AgentServicerDeps,
  type AuthSubject,
  type GrpcStatusCode,
  type ServicerContextLike,
  type ZctrlSnapshot,
} from '@repo/agent-channel-server';
import { PROTOCOL_VERSION } from '@repo/zctrl-agent-protocol';

import { hostsEntriesForPeer } from '../topology-broadcaster.service';

// Session-open behavior for routed peers, exercised through the REAL subnet matcher
// (app policy, injected into the shared servicer by the composition root).

class StubAuthContext {
  subject: AuthSubject | null = null;
  currentSubject(): AuthSubject | null {
    return this.subject;
  }
}

function abortContext(): { context: ServicerContextLike } {
  const abort = vi.fn(async (_code: GrpcStatusCode, message: string): Promise<never> => {
    throw new Error(`abort: ${message}`);
  });
  return {
    context: {
      abort: abort as unknown as ServicerContextLike['abort'],
      peer: () => 'ipv4:127.0.0.1:0',
    },
  };
}

function regReq(): AgentRegistrationRequest {
  return {
    protocolVersion: PROTOCOL_VERSION,
    deviceId: 'dev-1',
    agentVersion: '1.0.0',
    readiness: Readiness.READINESS_READY,
  };
}

function buildServicer(overrides: {
  zctrlRegistryReader: AgentServicerDeps['zctrlRegistryReader'];
  peerAnchorResolver: AgentServicerDeps['peerAnchorResolver'];
}): {
  servicer: AgentServicer;
  authContext: StubAuthContext;
  logger: { warning: Mock<(...args: any[]) => any> };
} {
  const authContext = new StubAuthContext();
  const logger = {
    warning: vi.fn(async () => undefined),
    info: vi.fn(async () => undefined),
    debug: vi.fn(async () => undefined),
    error: vi.fn(async () => undefined),
  };
  const deps: AgentServicerDeps = {
    registry: new ConnectionRegistry() as unknown as AgentServicerDeps['registry'],
    publisher: {} as AgentServicerDeps['publisher'],
    tokenService: { slideDeviceTtl: vi.fn(async () => true), deviceTtlS: 3600 },
    upgradeService: { upgradeAgent: vi.fn(async () => undefined) },
    authContext,
    zctrlRegistryReader: overrides.zctrlRegistryReader,
    peerAnchorResolver: overrides.peerAnchorResolver,
    buildEndpoints,
    hostsEntriesForPeer,
    maybeEnqueueCollectionOnRegister: async () => undefined,
    recordLiveSession: async () => undefined,
    results: {
      enqueuePhoneHome: vi.fn(async () => true),
      writeCollectorToResultsCache: vi.fn(async () => ({ ok: true, kept: 1 })),
    },
    agentVersionConfig: { expectedAgentVersion: '2.5.0' },
    grpcConfig: { externalPort: 443 },
    leaderConfig: { instanceId: 'zctrl-test' },
    bundleConfig: { bundlePath: '/nonexistent/main.js', unitPath: '/nonexistent/unit' },
    redisCache: { secretGet: vi.fn(async () => null) },
    readFile: async () => {
      const err = new Error('ENOENT') as Error & { code?: string };
      err.code = 'ENOENT';
      throw err;
    },
    logger,
    traceRelay: { isEnabled: vi.fn(() => false), forward: vi.fn(async () => undefined) },
    buildSessionAcceptedMessage: () => ({ sessionAccepted: {} }),
    buildTopologyUpdateMessage: (args) => ({ topologyUpdate: args }),
    buildBundleChunk: ({ data }) => ({ data }),
  };
  return { servicer: new AgentServicer(deps), authContext, logger };
}

function dev(id: string): AuthSubject {
  return { kind: 'device', deviceId: id, issuedAt: 1, ...NO_BOOT_BINDING };
}

describe('AgentServicer.OpenSession — routed peer anchor', () => {
  const routedSiteSnapshot: ZctrlSnapshot = [
    [
      'zctrl-2247-334-242-3427',
      [
        { iface: 'eno8303', subnet: '192.168.105.0/24', ip: '192.168.105.33' },
        { iface: 'eth3', subnet: '10.2.0.0/16', ip: '10.2.0.2' },
      ],
    ],
    [
      'zctrl-2247-334-242-3428',
      [
        { iface: 'eno8303', subnet: '192.168.105.0/24', ip: '192.168.105.215' },
        { iface: 'eth3', subnet: '10.2.0.0/16', ip: '10.2.0.3' },
      ],
    ],
  ];

  it.each(['10.9.0.210', '::ffff:10.9.0.210'])(
    'gives a routed /30 peer %s every zone controller in the session-open TopologyUpdate',
    async (peerIp) => {
      const resolve = vi.fn(async (): Promise<string | null> => '10.2.0.2');
      const { servicer, authContext, logger } = buildServicer({
        zctrlRegistryReader: {
          getAllZctrlHostnames: vi.fn(async () => []),
          getZctrlRegistrySnapshot: vi.fn(async () => routedSiteSnapshot),
        },
        peerAnchorResolver: { resolve },
      });
      authContext.subject = dev('dev-1');
      const { context } = abortContext();
      context.metadata = (key) => (key === 'x-real-ip' ? [peerIp] : []);

      const iterator = servicer.OpenSession(regReq(), context)[Symbol.asyncIterator]();
      await iterator.next();
      const topology = await iterator.next();

      expect(topology.value).toEqual({
        topologyUpdate: {
          bridges: [
            { address: 'zctrl-2247-334-242-3427:443', bridgeId: 'zctrl-2247-334-242-3427' },
            { address: 'zctrl-2247-334-242-3428:443', bridgeId: 'zctrl-2247-334-242-3428' },
          ],
          hostsEntries: [
            { ip: '10.2.0.2', hostname: 'zctrl-2247-334-242-3427' },
            { ip: '10.2.0.3', hostname: 'zctrl-2247-334-242-3428' },
          ],
        },
      });
      expect(resolve).toHaveBeenCalledWith('10.9.0.210');
      expect(logger.warning).not.toHaveBeenCalled();

      await iterator.return?.();
    },
  );

  it('opens the session and warns about the unresolved zctrl when the anchor resolver throws', async () => {
    const { servicer, authContext, logger } = buildServicer({
      zctrlRegistryReader: {
        getAllZctrlHostnames: vi.fn(async () => []),
        getZctrlRegistrySnapshot: vi.fn(
          async (): Promise<ZctrlSnapshot> => [
            [
              'zctrl-2247-334-242-3427',
              [
                { iface: 'eth3', subnet: '10.2.0.0/16', ip: '10.2.0.2' },
                { iface: 'eth4', subnet: '10.100.0.0/16', ip: '10.100.0.1' },
              ],
            ],
            ['zctrl-2247-334-242-3428', [{ iface: 'eth3', subnet: '10.2.0.0/16', ip: '10.2.0.3' }]],
          ],
        ),
      },
      peerAnchorResolver: {
        resolve: vi.fn(async (): Promise<string | null> => {
          throw new Error('probe exploded');
        }),
      },
    });
    authContext.subject = dev('dev-1');
    const { context } = abortContext();
    context.metadata = (key) => (key === 'x-real-ip' ? ['10.100.5.5'] : []);

    const iterator = servicer.OpenSession(regReq(), context)[Symbol.asyncIterator]();
    const accepted = await iterator.next();
    const topology = await iterator.next();

    expect(accepted.done).toBe(false);
    expect(topology.value).toEqual({
      topologyUpdate: {
        bridges: [
          { address: 'zctrl-2247-334-242-3427:443', bridgeId: 'zctrl-2247-334-242-3427' },
          { address: 'zctrl-2247-334-242-3428:443', bridgeId: 'zctrl-2247-334-242-3428' },
        ],
        hostsEntries: [{ ip: '10.100.0.1', hostname: 'zctrl-2247-334-242-3427' }],
      },
    });
    const partial = logger.warning.mock.calls.map(([msg]) => String(msg)).filter((msg) => msg.includes('partial'));
    expect(partial).toHaveLength(1);
    expect(partial[0]).toContain('zctrl-2247-334-242-3428');
    expect(partial[0]).not.toContain('zctrl-2247-334-242-3427');

    await iterator.return?.();
  });
});
