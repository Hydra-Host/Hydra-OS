import { Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { describe, expect, it, vi } from 'vitest';

import {
  AgentServicer,
  ConnectionRegistry,
  DeviceAuthInterceptor,
  GrpcServerService,
  resetGrpcConfigForTests,
  type GrpcTransportBindArgs,
  type GrpcTransportFactory,
  type GrpcTransportServer,
} from '@repo/agent-channel-server';
import { GatewayModule } from '../../agent/gateway/gateway.module.js';
import { ResultPublisherService } from '../../agent/result-publisher/result-publisher.service.js';
import { hostsEntriesForPeer } from '../../agent/topology-broadcaster/topology-broadcaster.service.js';
import type { ZctrlSnapshot } from '../../agent/topology-broadcaster/topology-broadcaster.types.js';
import { AgentTokenService } from '../../auth/agent-token.service.js';
import { AuthContextService } from '../../auth/auth-context.service.js';
import { AutoCollectionService } from '../../auto-collection/auto-collection.service.js';
import { RedisService } from '../../common/redis/redis.service.js';
import {
  adaptZctrlRegistryReader,
  AGENT_UPGRADE_SERVICE,
  buildAgentServicerDepsFromInjected,
  buildAuthInterceptorDepsFromInjected,
  buildGatewayModuleOptions,
  liveMarkerStore,
  agentConnectionCheck,
  PEER_ANCHOR_RESOLVER,
  ZCTRL_REGISTRY_READER,
  type AgentServicerCollaborators,
} from '../grpc-server-factory.js';

function buildFakeCollaborators(): AgentServicerCollaborators {
  return {
    registry: {} as AgentServicerCollaborators['registry'],
    publisher: {} as AgentServicerCollaborators['publisher'],
    tokenService: {} as AgentServicerCollaborators['tokenService'],
    authContext: { currentSubject: () => null } as AgentServicerCollaborators['authContext'],
    zctrlRegistryReader: {
      getAllZctrlHostnames: async () => [],
      getZctrlRegistrySnapshot: async () => [],
    } as AgentServicerCollaborators['zctrlRegistryReader'],
    redisCache: {} as AgentServicerCollaborators['redisCache'],
    results: {
      enqueuePhoneHome: async () => true,
      writeCollectorToResultsCache: async () => ({ ok: true, kept: 0 }),
    } as AgentServicerCollaborators['results'],
    upgradeService: {
      upgradeAgent: async () => undefined,
    } as AgentServicerCollaborators['upgradeService'],
    autoCollection: {
      maybeEnqueueCollectionOnRegister: async () => undefined,
    },
    peerAnchorResolver: { resolve: async () => null },
    liveMarkers: {
      exists: async () => false,
      set: async () => 'OK',
      hget: async () => null,
      hset: async () => 1,
      hgetall: async () => ({}),
    },
    isAgentConnected: () => false,
  } satisfies AgentServicerCollaborators;
}

async function compileGatewayTestingModule(overrides: { transportFactory?: GrpcTransportFactory } = {}) {
  const FAKE_RESULTS_ADAPTER = Symbol('FAKE_RESULTS_ADAPTER');
  const fakeTokenService = {
    verify: vi.fn().mockResolvedValue(null),
  };
  const fakeAuthContextService = {
    bind: vi.fn().mockImplementation(async <T>(_s: unknown, fn: () => Promise<T>) => fn()),
    currentSubject: vi.fn().mockReturnValue(null),
  };
  const fakeRegistry = { isConnected: vi.fn().mockReturnValue(false) } as unknown as ConnectionRegistry;
  const fakePublisher = {} as ResultPublisherService;
  const fakeReader = {
    getAllZctrlHostnames: vi.fn().mockResolvedValue([]),
    getZctrlRegistrySnapshot: vi.fn().mockResolvedValue([]),
  };
  const fakeRedis = {
    secretGet: vi.fn().mockResolvedValue(null),
    exists: vi.fn().mockResolvedValue(false),
    set: vi.fn().mockResolvedValue('OK'),
    hget: vi.fn().mockResolvedValue(null),
    hset: vi.fn().mockResolvedValue(1),
    hgetall: vi.fn().mockResolvedValue({}),
  } as unknown as RedisService;
  const fakeResultsAdapter = {
    enqueuePhoneHome: vi.fn().mockResolvedValue(true),
    writeCollectorToResultsCache: vi.fn().mockResolvedValue({ ok: true, kept: 0 }),
  };
  const fakeUpgradeService = {
    upgradeAgent: vi.fn().mockResolvedValue(undefined),
  };
  const fakeAutoCollection = {
    maybeEnqueueCollectionOnRegister: vi.fn().mockResolvedValue(undefined),
  };
  @Global()
  @Module({
    providers: [
      { provide: AgentTokenService, useValue: fakeTokenService },
      { provide: AuthContextService, useValue: fakeAuthContextService },
      { provide: ConnectionRegistry, useValue: fakeRegistry },
      { provide: ResultPublisherService, useValue: fakePublisher },
      { provide: ZCTRL_REGISTRY_READER, useValue: fakeReader },
      { provide: RedisService, useValue: fakeRedis },
      { provide: FAKE_RESULTS_ADAPTER, useValue: fakeResultsAdapter },
      { provide: AGENT_UPGRADE_SERVICE, useValue: fakeUpgradeService },
      { provide: AutoCollectionService, useValue: fakeAutoCollection },
      { provide: PEER_ANCHOR_RESOLVER, useValue: { resolve: async () => null } },
    ],
    exports: [
      AgentTokenService,
      AuthContextService,
      ConnectionRegistry,
      ResultPublisherService,
      ZCTRL_REGISTRY_READER,
      RedisService,
      FAKE_RESULTS_ADAPTER,
      AGENT_UPGRADE_SERVICE,
      AutoCollectionService,
      PEER_ANCHOR_RESOLVER,
    ],
  })
  class TestAuthShimModule {}

  const moduleRef = await Test.createTestingModule({
    imports: [
      TestAuthShimModule,
      GatewayModule.forRoot({
        ...buildGatewayModuleOptions({
          tokenServiceToken: AgentTokenService,
          authContextServiceToken: AuthContextService,
          connectionRegistryToken: ConnectionRegistry,
          resultPublisherToken: ResultPublisherService,
          zctrlRegistryReaderToken: ZCTRL_REGISTRY_READER,
          peerAnchorResolverToken: PEER_ANCHOR_RESOLVER,
          redisCacheToken: RedisService,
          resultsAdapterToken: FAKE_RESULTS_ADAPTER,
          agentUpgradeServiceToken: AGENT_UPGRADE_SERVICE,
          autoCollectionServiceToken: AutoCollectionService,
        }),
        ...(overrides.transportFactory !== undefined ? { transportFactory: overrides.transportFactory } : {}),
      }),
    ],
  }).compile();

  return { moduleRef, fakeUpgradeService, fakeAutoCollection };
}

describe('grpc-server-factory wiring', () => {
  it('startServer delegates to the injected transport factory with the configured bindHost/port', async () => {
    const captured: { args: GrpcTransportBindArgs | null; closeCalls: { graceSeconds: number }[] } = {
      args: null,
      closeCalls: [],
    };
    const transportServer: GrpcTransportServer = {
      close: vi.fn().mockImplementation(async (opts: { graceSeconds: number }) => {
        captured.closeCalls.push(opts);
      }),
    };
    const transportFactory: GrpcTransportFactory = {
      startServer: vi.fn().mockImplementation(async (args: GrpcTransportBindArgs) => {
        captured.args = args;
        return transportServer;
      }),
    };

    const fakeCollaborators = buildFakeCollaborators();

    const service = new GrpcServerService({
      servicerFactory: {
        build: () => new AgentServicer(buildAgentServicerDepsFromInjected(fakeCollaborators)),
      },
      authInterceptorFactory: {
        build: () => {
          const deps = buildAuthInterceptorDepsFromInjected();
          return new DeviceAuthInterceptor(deps.tokenService, deps.binder, deps.logger);
        },
      },
      transportFactory,
    });

    const handle = await service.startServer({
      internalPort: 50051,
      internalHost: '127.0.0.1',
      jobId: '00000000-0000-0000-0000-000000000000',
    });

    expect(captured.args).not.toBeNull();
    expect(captured.args?.bindHost).toBe('127.0.0.1');
    expect(captured.args?.port).toBe(50051);
    expect(captured.args?.interceptors[0]).toBeInstanceOf(DeviceAuthInterceptor);
    expect(captured.args?.servicer).toBeInstanceOf(AgentServicer);

    await handle.close({ graceSeconds: 5 });
    expect(captured.closeCalls).toEqual([{ graceSeconds: 5 }]);
  });

  it('injects the REAL hostsEntriesForPeer subnet matcher into the servicer deps', () => {
    const deps = buildAgentServicerDepsFromInjected(buildFakeCollaborators());
    // Identity, not shape: swapping in a stub like `() => []` must fail this test.
    expect(deps.hostsEntriesForPeer).toBe(hostsEntriesForPeer);
  });

  it('buildAuthInterceptorDepsFromInjected default token verifier returns null (every RPC aborts UNAUTHENTICATED)', async () => {
    const interceptorDeps = buildAuthInterceptorDepsFromInjected();
    const subject = await interceptorDeps.tokenService.verify('any-bearer-token');
    expect(subject).toBeNull();
  });

  it('adapts zctrl registry snapshots without a job id', async () => {
    const getAllZctrlHostnames = vi.fn(async () => ['zctrl-a']);
    const getZctrlRegistrySnapshot = vi.fn(
      async (): Promise<ZctrlSnapshot> => [['zctrl-a', [{ iface: 'eth0', subnet: '10.0.0.0/24', ip: '10.0.0.231' }]]],
    );
    const reader = adaptZctrlRegistryReader({
      getAllZctrlHostnames,
      getZctrlRegistrySnapshot,
    });

    await expect(reader.getZctrlRegistrySnapshot()).resolves.toEqual([
      ['zctrl-a', [{ iface: 'eth0', subnet: '10.0.0.0/24', ip: '10.0.0.231' }]],
    ]);
    expect(getZctrlRegistrySnapshot).toHaveBeenCalledWith('');
  });

  it('rejects a redis cache that cannot hold the live markers', () => {
    expect(() => liveMarkerStore({ secretGet: async () => null })).toThrow('live marker');
  });

  it('rejects a registry that cannot say whether an agent is connected', () => {
    expect(() => agentConnectionCheck({})).toThrow('isConnected');
  });

  it('wires the servicer agent session recorder over the injected redis and registry', async () => {
    const redis = {
      secretGet: vi.fn(async () => null),
      exists: vi.fn(async () => true),
      set: vi.fn(async () => 'OK'),
      hget: vi.fn(async (_key: string, _field: string) => null),
      hset: vi.fn(async (_key: string, _mapping: Record<string, string>, _ttl?: number) => 1),
      hgetall: vi.fn(async () => ({})),
    };
    const registry = { isConnected: vi.fn((_deviceId: string) => true) };
    const options = buildGatewayModuleOptions({
      tokenServiceToken: AgentTokenService,
      authContextServiceToken: AuthContextService,
      connectionRegistryToken: ConnectionRegistry,
      resultPublisherToken: ResultPublisherService,
      zctrlRegistryReaderToken: ZCTRL_REGISTRY_READER,
      peerAnchorResolverToken: PEER_ANCHOR_RESOLVER,
      redisCacheToken: RedisService,
      resultsAdapterToken: Symbol('FAKE_RESULTS_ADAPTER'),
      agentUpgradeServiceToken: AGENT_UPGRADE_SERVICE,
      autoCollectionServiceToken: AutoCollectionService,
    });
    const injected = (options.agentServicerDepsInject ?? []).map((token) =>
      token === RedisService ? redis : token === ConnectionRegistry ? registry : {},
    );

    await options.agentServicerDeps(...injected).recordAgentSession?.({
      deviceId: 'dev-1',
      kind: 'open',
      peerIp: '10.0.1.60',
      bootId: null,
      planId: null,
    });

    expect(registry.isConnected).toHaveBeenCalledWith('dev-1');
    const [key, mapping, ttl] = redis.hset.mock.calls[0] ?? [];
    expect(key).toBe('agent:session:dev-1');
    expect(ttl).toBe(86_400);
    expect(Object.values(mapping ?? {}).map((raw) => JSON.parse(raw))).toEqual([
      expect.objectContaining({ connected: true, held: true, peerIp: '10.0.1.60' }),
    ]);
  });

  it('forwards the recorded session events to the hub through the injected results adapter', async () => {
    const redis = {
      secretGet: vi.fn(async () => null),
      exists: vi.fn(async () => true),
      set: vi.fn(async () => 'OK'),
      hget: vi.fn(async (_key: string, _field: string) => null),
      hset: vi.fn(async (_key: string, _mapping: Record<string, string>, _ttl?: number) => 1),
      hgetall: vi.fn(async () => ({})),
    };
    const registry = { isConnected: vi.fn((_deviceId: string) => false) };
    const results = { enqueueAgentSession: vi.fn(async (_args: unknown) => true) };
    const resultsToken = Symbol('FAKE_RESULTS_ADAPTER');
    const options = buildGatewayModuleOptions({
      tokenServiceToken: AgentTokenService,
      authContextServiceToken: AuthContextService,
      connectionRegistryToken: ConnectionRegistry,
      resultPublisherToken: ResultPublisherService,
      zctrlRegistryReaderToken: ZCTRL_REGISTRY_READER,
      peerAnchorResolverToken: PEER_ANCHOR_RESOLVER,
      redisCacheToken: RedisService,
      resultsAdapterToken: resultsToken,
      agentUpgradeServiceToken: AGENT_UPGRADE_SERVICE,
      autoCollectionServiceToken: AutoCollectionService,
    });
    const injected = (options.agentServicerDepsInject ?? []).map((token) =>
      token === RedisService ? redis : token === ConnectionRegistry ? registry : token === resultsToken ? results : {},
    );

    await options.agentServicerDeps(...injected).recordAgentSession?.({
      deviceId: 'dev-1',
      kind: 'close',
      peerIp: '10.0.1.60',
      bootId: 'boot-1',
      planId: 'plan-1',
    });

    expect(redis.hset).toHaveBeenCalledOnce();
    expect(results.enqueueAgentSession).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ device_id: 'dev-1', kind: 'close', boot_id: 'boot-1', plan_id: 'plan-1' }),
    );
  });

  it('wires the servicer live session recorder over the injected redis', async () => {
    const redis = {
      secretGet: vi.fn(async () => null),
      exists: vi.fn(async (_key: string) => true),
      set: vi.fn(async (_key: string, _value: string, _ttl?: number) => 'OK'),
      hget: vi.fn(async () => null),
      hset: vi.fn(async () => 1),
      hgetall: vi.fn(async () => ({})),
    };
    const options = buildGatewayModuleOptions({
      tokenServiceToken: AgentTokenService,
      authContextServiceToken: AuthContextService,
      connectionRegistryToken: ConnectionRegistry,
      resultPublisherToken: ResultPublisherService,
      zctrlRegistryReaderToken: ZCTRL_REGISTRY_READER,
      peerAnchorResolverToken: PEER_ANCHOR_RESOLVER,
      redisCacheToken: RedisService,
      resultsAdapterToken: Symbol('FAKE_RESULTS_ADAPTER'),
      agentUpgradeServiceToken: AGENT_UPGRADE_SERVICE,
      autoCollectionServiceToken: AutoCollectionService,
    });
    const injected = (options.agentServicerDepsInject ?? []).map((token) =>
      token === RedisService ? redis : token === ConnectionRegistry ? { isConnected: () => false } : {},
    );

    await options.agentServicerDeps(...injected).recordLiveSession('AA:BB:CC:DD:EE:01', '10.0.1.50');

    expect(redis.exists).toHaveBeenCalledWith('ipxe:chain:aa:bb:cc:dd:ee:01');
    expect(redis.set).toHaveBeenCalledWith('live:session:aa:bb:cc:dd:ee:01', expect.any(String), 86_400);
    expect(JSON.parse(String(redis.set.mock.calls[0]?.[1]))).toMatchObject({ peerIp: '10.0.1.50' });
  });

  it('GatewayModule.forRoot via buildGatewayModuleOptions resolves GrpcServerService from a Nest DI context', async () => {
    const { moduleRef, fakeUpgradeService, fakeAutoCollection } = await compileGatewayTestingModule();

    const grpcServer = moduleRef.get(GrpcServerService);
    expect(grpcServer).toBeInstanceOf(GrpcServerService);

    const interceptor = moduleRef.get(DeviceAuthInterceptor);
    expect(interceptor).toBeInstanceOf(DeviceAuthInterceptor);

    const servicer = moduleRef.get(AgentServicer);
    expect(servicer).toBeInstanceOf(AgentServicer);

    const servicerDeps = (
      servicer as unknown as {
        deps: {
          upgradeService: unknown;
          maybeEnqueueCollectionOnRegister: (deviceId: string) => Promise<void>;
          buildTopologyUpdateMessage: (args: {
            bridges: readonly unknown[];
            hostsEntries: readonly unknown[];
          }) => unknown;
        };
      }
    ).deps;
    expect(servicerDeps.upgradeService).toBe(fakeUpgradeService);
    expect(
      servicerDeps.buildTopologyUpdateMessage({
        bridges: [{ address: 'zctrl-a:443', bridgeId: 'zctrl-a' }],
        hostsEntries: [{ ip: '10.0.0.231', hostname: 'zctrl-a' }],
      }),
    ).toEqual({
      topologyUpdate: {
        bridges: [{ address: 'zctrl-a:443', bridgeId: 'zctrl-a' }],
        hostsEntries: [{ ip: '10.0.0.231', hostname: 'zctrl-a' }],
      },
    });

    await servicerDeps.maybeEnqueueCollectionOnRegister('device-xyz');
    expect(fakeAutoCollection.maybeEnqueueCollectionOnRegister).toHaveBeenCalledWith('device-xyz');

    await moduleRef.close();
  });

  it('moduleRef.init() drives onModuleInit and binds the listener via the transport factory', async () => {
    const startServer = vi.fn().mockResolvedValue({
      close: vi.fn().mockResolvedValue(undefined),
    } satisfies GrpcTransportServer);
    resetGrpcConfigForTests();
    const { moduleRef } = await compileGatewayTestingModule({ transportFactory: { startServer } });

    try {
      await moduleRef.init();

      expect(startServer).toHaveBeenCalledTimes(1);
      const bindArgs = startServer.mock.calls[0][0] as GrpcTransportBindArgs;
      expect(bindArgs.servicer).toBeInstanceOf(AgentServicer);
      expect(bindArgs.interceptors[0]).toBeInstanceOf(DeviceAuthInterceptor);
    } finally {
      await moduleRef.close();
      resetGrpcConfigForTests();
    }
  });
});
