import { createHash } from 'node:crypto';

import { PROTOCOL_VERSION } from '@repo/zctrl-agent-protocol';
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';

import {
  NO_BOOT_BINDING,
  type AuthSubject,
  type BootBinding,
  type BootstrapSubject,
  type DeviceSubject,
  type DiscoverySubject,
  type ZctrlSubject,
} from '../../auth-subject';
import { NIL_DEVICE_ID } from '../../constants';
import { ConnectionRegistry } from '../../registry/connection-registry.service';
import type { SessionIntegrityDeps, SessionTokenState } from '../../session-integrity';
import { buildEndpoints } from '../../topology/endpoints';
import type { ZctrlSnapshot } from '../../topology/topology-types';
import { AgentServicer, classifyCollectorPartial } from '../agent.servicer';
import {
  BundleArtifact,
  GrpcStatusCode,
  PartialResultStatus,
  Readiness,
  WorkResponseStatus,
  type AgentRegistrationRequest,
  type AgentServicerDeps,
  type AgentSessionEvent,
  type BundleRequestMsg,
  type ConsoleFrameEnvelopeMsg,
  type ConsoleStreamPort,
  type DeviceCredentialMsg,
  type LogBatchRequest,
  type LogEntryRequest,
  type PartialResultRequest,
  type PhoneHomeRequestMsg,
  type ResultPublisherPort,
  type ServicerContextLike,
  type SessionLiveEvent,
  type WorkProgressRequest,
  type WorkResponseRequest,
} from '../agent.servicer.types';

class AbortError extends Error {
  constructor(
    public readonly code: GrpcStatusCode,
    message: string,
  ) {
    super(message);
    this.name = 'AbortError';
  }
}

function abortContext(): {
  context: ServicerContextLike;
  abort: Mock<(...args: any[]) => any>;
} {
  const abort = vi.fn(async (code: GrpcStatusCode, message: string): Promise<never> => {
    throw new AbortError(code, message);
  });
  const context: ServicerContextLike = {
    abort: abort as unknown as ServicerContextLike['abort'],
    peer: () => 'ipv4:127.0.0.1:0',
  };
  return { context, abort };
}

class StubAuthContext {
  subject: AuthSubject | null = null;
  currentSubject(): AuthSubject | null {
    return this.subject;
  }
}

function fakeSerializeable(workId: string): { serializeToString: () => Uint8Array } {
  return { serializeToString: () => new TextEncoder().encode(`bytes:${workId}`) };
}

function workResponseReq(args: { workId: string; status?: number }): WorkResponseRequest {
  return {
    workId: args.workId,
    status: args.status ?? WorkResponseStatus.STATUS_SUCCESS,
    output: fakeSerializeable(args.workId).serializeToString(),
  };
}

function workProgressReq(workId: string, progress = 0.5, message = 'halfway'): WorkProgressRequest {
  return { workId, progress, message };
}

function partialResultReq(args: {
  workId: string;
  unit?: string;
  status?: number;
  data?: string;
}): PartialResultRequest {
  return {
    workId: args.workId,
    unit: args.unit ?? 'cpu',
    status: args.status ?? PartialResultStatus.STATUS_SUCCESS,
    data: args.data ?? '',
  };
}

function logBatchReq(deviceId: string, entries: LogEntryRequest[] = []): LogBatchRequest {
  return { deviceId, entries };
}

function bundleReq(sha256: string, artifact: number = BundleArtifact.ARTIFACT_BUNDLE): BundleRequestMsg {
  return { sha256, artifact };
}

interface DepsOverrides {
  authContext?: StubAuthContext;
  publisher?: AgentServicerDeps['publisher'];
  tokenService?: AgentServicerDeps['tokenService'];
  logger?: AgentServicerDeps['logger'];
  readFile?: AgentServicerDeps['readFile'];
  bundleConfig?: AgentServicerDeps['bundleConfig'];
  redisCache?: AgentServicerDeps['redisCache'];
  results?: AgentServicerDeps['results'];
  zctrlRegistryReader?: AgentServicerDeps['zctrlRegistryReader'];
  peerAnchorResolver?: AgentServicerDeps['peerAnchorResolver'];
  registry?: AgentServicerDeps['registry'];
  agentVersionConfig?: AgentServicerDeps['agentVersionConfig'];
  upgradeService?: AgentServicerDeps['upgradeService'];
  maybeEnqueueCollectionOnRegister?: AgentServicerDeps['maybeEnqueueCollectionOnRegister'];
  onSessionLive?: AgentServicerDeps['onSessionLive'];
  recordLiveSession?: AgentServicerDeps['recordLiveSession'];
  recordAgentSession?: AgentServicerDeps['recordAgentSession'];
  buildSessionAcceptedMessage?: AgentServicerDeps['buildSessionAcceptedMessage'];
  buildTopologyUpdateMessage?: AgentServicerDeps['buildTopologyUpdateMessage'];
  buildEndpoints?: AgentServicerDeps['buildEndpoints'];
  hostsEntriesForPeer?: AgentServicerDeps['hostsEntriesForPeer'];
  buildBundleChunk?: AgentServicerDeps['buildBundleChunk'];
  grpcConfig?: AgentServicerDeps['grpcConfig'];
  leaderConfig?: AgentServicerDeps['leaderConfig'];
  traceRelay?: AgentServicerDeps['traceRelay'];
  consoleStream?: AgentServicerDeps['consoleStream'];
  sessionIntegrity?: SessionIntegrityDeps;
}

function buildServicer(overrides: DepsOverrides = {}): {
  servicer: AgentServicer;
  authContext: StubAuthContext;
  publisher: MockedPublisher;
  logger: {
    warning: Mock<(...args: any[]) => any>;
    info: Mock<(...args: any[]) => any>;
    debug: Mock<(...args: any[]) => any>;
    error: Mock<(...args: any[]) => any>;
  };
  traceRelay: {
    isEnabled: Mock<() => boolean>;
    forward: Mock<(otlpTraces: Uint8Array) => Promise<void>>;
  };
} {
  const authContext = overrides.authContext ?? new StubAuthContext();
  const publisher: MockedPublisher = (overrides.publisher as MockedPublisher | undefined) ?? makePublisher();
  const logger = {
    warning: vi.fn(async () => undefined),
    info: vi.fn(async () => undefined),
    debug: vi.fn(async () => undefined),
    error: vi.fn(async () => undefined),
  };
  const traceRelay = {
    isEnabled: vi.fn(() => true),
    forward: vi.fn(async (_otlpTraces: Uint8Array) => undefined),
  };
  const deps: AgentServicerDeps = {
    registry: overrides.registry ?? {
      register: vi.fn(async () => {
        throw new Error('registry.register not stubbed');
      }) as unknown as AgentServicerDeps['registry']['register'],
      unregister: vi.fn(async () => undefined),
    },
    publisher,
    tokenService: overrides.tokenService ?? {
      slideDeviceTtl: vi.fn(async () => true),
      deviceTtlS: 3600,
    },
    upgradeService: overrides.upgradeService ?? { upgradeAgent: vi.fn(async () => undefined) },
    authContext,
    zctrlRegistryReader: overrides.zctrlRegistryReader ?? {
      getAllZctrlHostnames: vi.fn(async () => []),
      getZctrlRegistrySnapshot: vi.fn(async () => []),
    },
    peerAnchorResolver: overrides.peerAnchorResolver ?? { resolve: vi.fn(async () => null) },
    buildEndpoints: overrides.buildEndpoints ?? (() => []),
    hostsEntriesForPeer: overrides.hostsEntriesForPeer ?? (async () => ({ hostsEntries: [], missingZctrls: [] })),
    maybeEnqueueCollectionOnRegister: overrides.maybeEnqueueCollectionOnRegister ?? (async () => undefined),
    onSessionLive: overrides.onSessionLive,
    recordLiveSession: overrides.recordLiveSession ?? (async () => undefined),
    recordAgentSession: overrides.recordAgentSession,
    results: overrides.results ?? {
      enqueuePhoneHome: vi.fn(async () => true),
      writeCollectorToResultsCache: vi.fn(async () => ({ ok: true, kept: 1 })),
    },
    agentVersionConfig: overrides.agentVersionConfig ?? { expectedAgentVersion: '2.5.0' },
    grpcConfig: overrides.grpcConfig ?? { externalPort: 443 },
    leaderConfig: overrides.leaderConfig ?? { instanceId: 'zctrl-test' },
    bundleConfig: overrides.bundleConfig ?? { bundlePath: '/nonexistent/main.js', unitPath: '/nonexistent/unit' },
    redisCache: overrides.redisCache ?? { secretGet: vi.fn(async () => null) },
    readFile:
      overrides.readFile ??
      (async () => {
        const err = new Error('ENOENT') as Error & { code?: string };
        err.code = 'ENOENT';
        throw err;
      }),
    logger,
    traceRelay: overrides.traceRelay ?? traceRelay,
    consoleStream: overrides.consoleStream,
    sessionIntegrity: overrides.sessionIntegrity,
    buildSessionAcceptedMessage: overrides.buildSessionAcceptedMessage ?? (() => ({ sessionAccepted: {} })),
    buildTopologyUpdateMessage: overrides.buildTopologyUpdateMessage ?? ((args) => ({ topologyUpdate: args })),
    buildBundleChunk: overrides.buildBundleChunk ?? (({ data }) => ({ data })),
  };
  const servicer = new AgentServicer(deps);
  return { servicer, authContext, publisher, logger, traceRelay };
}

type MockedPublisher = {
  [K in keyof ResultPublisherPort]: Mock<(...args: any[]) => any>;
};

function makePublisher(meta: Record<string, Record<string, unknown> | null> = {}): MockedPublisher {
  const metaMap = new Map<string, Record<string, unknown> | null>(Object.entries(meta));
  return {
    getDispatchMeta: vi.fn(async (workId: string) => metaMap.get(workId) ?? null),
    publishResult: vi.fn(async () => undefined),
    publishProgress: vi.fn(async () => undefined),
    publishPartial: vi.fn(async () => undefined),
  };
}

function dev(id: string): DeviceSubject {
  return { kind: 'device', deviceId: id, issuedAt: 1, ...NO_BOOT_BINDING };
}

function discovery(id = 'aa:bb'): DiscoverySubject {
  return { kind: 'discovery', discoveryId: id, issuedAt: 1, expiresAt: 2, ...NO_BOOT_BINDING };
}

function zctrl(id: string): ZctrlSubject {
  return { kind: 'bridge', bridgeId: id, issuedAt: 1 };
}

function regReq(args: Partial<AgentRegistrationRequest> = {}): AgentRegistrationRequest {
  return {
    protocolVersion: args.protocolVersion ?? PROTOCOL_VERSION,
    deviceId: args.deviceId ?? 'dev-1',
    agentVersion: args.agentVersion ?? '1.0.0',
    readiness: args.readiness ?? Readiness.READINESS_READY,
    ...(args.nomadCertsPresent === undefined ? {} : { nomadCertsPresent: args.nomadCertsPresent }),
    ...(args.netbirdConnected === undefined ? {} : { netbirdConnected: args.netbirdConnected }),
  };
}

function bootstrap(grants: BootstrapSubject['grants'] = 'device', subjectId = 'dev-boot'): BootstrapSubject {
  return {
    kind: 'bootstrap',
    grants,
    subjectId,
    tokenHash: 'h'.repeat(64),
    issuedAt: 1,
    expiresAt: 2,
    ...NO_BOOT_BINDING,
  };
}

interface BootstrapExchangeMock {
  consumeBootstrapHash: Mock<(tokenHash: string) => Promise<BootstrapSubject | null>>;
  rotate: Mock<
    (kind: BootstrapSubject['grants'], subjectId: string, binding: BootBinding) => Promise<DeviceCredentialMsg>
  >;
  isTransientRotateError: Mock<(error: unknown) => boolean>;
}

interface BootstrapTokenServiceMock {
  slideDeviceTtl: Mock<(deviceId: string) => Promise<boolean>>;
  deviceTtlS: number;
  bootstrapExchange: BootstrapExchangeMock;
}

function bootstrapTokenService(overrides: Partial<BootstrapExchangeMock> = {}): BootstrapTokenServiceMock {
  return {
    slideDeviceTtl: vi.fn(async (_deviceId: string) => true),
    deviceTtlS: 3600,
    bootstrapExchange: {
      consumeBootstrapHash: vi.fn(async (_tokenHash: string): Promise<BootstrapSubject | null> => bootstrap()),
      rotate: vi.fn(
        async (_kind: BootstrapSubject['grants'], _subjectId: string): Promise<DeviceCredentialMsg> => ({
          token: 'fresh-token',
          expiresInS: 86_400,
        }),
      ),
      isTransientRotateError: vi.fn((_error: unknown) => false),
      ...overrides,
    },
  };
}

async function drainSession(stream: AsyncIterable<unknown>): Promise<unknown[]> {
  const out: unknown[] = [];
  for await (const m of stream) out.push(m);
  return out;
}

describe('AgentServicer.OpenSession — protocol-version gate', () => {
  it('rejects an unsupported protocolVersion with FAILED_PRECONDITION before any auth checks', async () => {
    const { servicer } = buildServicer();
    const { context, abort } = abortContext();
    const stream = servicer.OpenSession(regReq({ protocolVersion: PROTOCOL_VERSION + 1 }), context);
    await expect(drainSession(stream)).rejects.toBeInstanceOf(AbortError);
    expect(abort).toHaveBeenCalledOnce();
    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.FAILED_PRECONDITION);
    expect(abort.mock.calls[0][1]).toContain(String(PROTOCOL_VERSION + 1));
    expect(abort.mock.calls[0][1]).toContain(`the zone controller speaks ${PROTOCOL_VERSION}`);
  });

  it('proceeds to SessionAccepted when protocolVersion matches PROTOCOL_VERSION', async () => {
    const registry = new ConnectionRegistry();
    const { servicer, authContext } = buildServicer({
      registry: registry as unknown as AgentServicerDeps['registry'],
    });
    authContext.subject = dev('dev-1');
    const { context, abort } = abortContext();

    const iterator = servicer
      .OpenSession(regReq({ protocolVersion: PROTOCOL_VERSION }), context)
      [Symbol.asyncIterator]();
    expect(await iterator.next()).toEqual({ value: { sessionAccepted: {} }, done: false });
    expect(abort).not.toHaveBeenCalled();
  });
});

describe('AgentServicer.OpenSession — auth-subject enforcement', () => {
  it('rejects device_id mismatch with PERMISSION_DENIED (CLAIMED + AUTHED in msg)', async () => {
    const { servicer, authContext } = buildServicer();
    authContext.subject = dev('AUTHED');
    const { context, abort } = abortContext();
    const stream = servicer.OpenSession(regReq({ deviceId: 'CLAIMED' }), context);
    await expect(drainSession(stream)).rejects.toBeInstanceOf(AbortError);
    expect(abort).toHaveBeenCalledOnce();
    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.PERMISSION_DENIED);
    expect(abort.mock.calls[0][1]).toMatch(/CLAIMED.*AUTHED/);
  });

  it('rejects discovery token registering as non-nil device_id', async () => {
    const { servicer, authContext } = buildServicer();
    authContext.subject = discovery();
    const { context, abort } = abortContext();
    const stream = servicer.OpenSession(regReq({ deviceId: 'whatever' }), context);
    await expect(drainSession(stream)).rejects.toBeInstanceOf(AbortError);
    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.PERMISSION_DENIED);
    expect(abort.mock.calls[0][1]).toContain('discovery tokens may only register as the nil UUID');
    expect(abort.mock.calls[0][1]).toContain('whatever');
  });

  it('rejects when no subject is bound', async () => {
    const { servicer } = buildServicer();
    const { context, abort } = abortContext();
    const stream = servicer.OpenSession(regReq({ deviceId: 'dev-1' }), context);
    await expect(drainSession(stream)).rejects.toBeInstanceOf(AbortError);
    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.PERMISSION_DENIED);
  });
});

describe('AgentServicer.OpenSession — initial topology', () => {
  it('uses one registry snapshot for SessionAccepted and a subnet matched TopologyUpdate', async () => {
    const registry = new ConnectionRegistry();
    const getAllZctrlHostnames = vi.fn(async () => ['unstable-bridge']);
    const getZctrlRegistrySnapshot = vi.fn(
      async (): Promise<ZctrlSnapshot> => [
        ['bridge-a', [{ iface: 'eth0', subnet: '10.0.0.0/24', ip: '10.0.0.231' }]],
        ['bridge-b', [{ iface: 'eth0', subnet: '10.0.0.0/24', ip: '10.0.0.232' }]],
      ],
    );
    // Subnet matching itself is app policy (zctrl-network); the servicer receives it injected.
    const hostsEntriesForPeer = vi.fn(async (peerIp: string | null) => ({
      hostsEntries:
        peerIp === '10.0.0.5'
          ? [
              { ip: '10.0.0.231', hostname: 'bridge-a' },
              { ip: '10.0.0.232', hostname: 'bridge-b' },
            ]
          : [],
      missingZctrls: [],
    }));
    const { servicer, authContext } = buildServicer({
      registry: registry as unknown as AgentServicerDeps['registry'],
      zctrlRegistryReader: { getAllZctrlHostnames, getZctrlRegistrySnapshot },
      buildEndpoints,
      hostsEntriesForPeer,
      buildSessionAcceptedMessage: (args) => ({ sessionAccepted: args }),
    });
    authContext.subject = dev('dev-1');
    const { context } = abortContext();
    context.metadata = (key) => (key === 'x-real-ip' ? ['10.0.0.5'] : []);

    const iterator = servicer.OpenSession(regReq(), context)[Symbol.asyncIterator]();
    expect(await iterator.next()).toEqual({
      value: {
        sessionAccepted: {
          bridgeId: 'zctrl-test',
          topology: [
            { address: 'bridge-a:443', bridgeId: 'bridge-a' },
            { address: 'bridge-b:443', bridgeId: 'bridge-b' },
          ],
          agentVersion: '2.5.0',
        },
      },
      done: false,
    });
    expect(await iterator.next()).toEqual({
      value: {
        topologyUpdate: {
          bridges: [
            { address: 'bridge-a:443', bridgeId: 'bridge-a' },
            { address: 'bridge-b:443', bridgeId: 'bridge-b' },
          ],
          hostsEntries: [
            { ip: '10.0.0.231', hostname: 'bridge-a' },
            { ip: '10.0.0.232', hostname: 'bridge-b' },
          ],
        },
      },
      done: false,
    });
    expect(getZctrlRegistrySnapshot).toHaveBeenCalledOnce();
    expect(getAllZctrlHostnames).not.toHaveBeenCalled();
    // x-real-ip parsing feeds the injected matcher with the registry snapshot and the anchor resolver.
    expect(hostsEntriesForPeer).toHaveBeenCalledWith(
      '10.0.0.5',
      [
        ['bridge-a', [{ iface: 'eth0', subnet: '10.0.0.0/24', ip: '10.0.0.231' }]],
        ['bridge-b', [{ iface: 'eth0', subnet: '10.0.0.0/24', ip: '10.0.0.232' }]],
      ],
      expect.anything(),
    );

    await iterator.return?.();
  });

  it('sends a TopologyUpdate without host rows when no zone controller subnet matches', async () => {
    const registry = new ConnectionRegistry();
    const hostsEntriesForPeer = vi.fn(async () => ({ hostsEntries: [], missingZctrls: ['bridge-a'] }));
    const { servicer, authContext, logger } = buildServicer({
      registry: registry as unknown as AgentServicerDeps['registry'],
      zctrlRegistryReader: {
        getAllZctrlHostnames: vi.fn(async () => []),
        getZctrlRegistrySnapshot: vi.fn(
          async (): Promise<ZctrlSnapshot> => [
            ['bridge-a', [{ iface: 'eth0', subnet: '192.168.1.0/24', ip: '192.168.1.231' }]],
          ],
        ),
      },
      buildEndpoints,
      hostsEntriesForPeer,
    });
    authContext.subject = dev('dev-1');
    const { context } = abortContext();
    context.metadata = (key) => (key === 'x-forwarded-for' ? ['invalid, 10.0.0.5'] : []);

    const iterator = servicer.OpenSession(regReq(), context)[Symbol.asyncIterator]();
    await iterator.next();
    expect(await iterator.next()).toEqual({
      value: {
        topologyUpdate: {
          bridges: [{ address: 'bridge-a:443', bridgeId: 'bridge-a' }],
          hostsEntries: [],
        },
      },
      done: false,
    });
    // Rightmost valid x-forwarded-for entry wins (the trusted-proxy appended one).
    expect(hostsEntriesForPeer).toHaveBeenCalledWith('10.0.0.5', expect.anything(), expect.anything());
    const partial = logger.warning.mock.calls.map(([msg]) => String(msg)).filter((msg) => msg.includes('partial'));
    expect(partial).toHaveLength(1);
    expect(partial[0]).toContain('peer=10.0.0.5');
    expect(partial[0]).toContain('unresolved zone controllers=[bridge-a]');

    await iterator.return?.();
  });
});

describe('AgentServicer.OpenSession — transport cancel reaps the session', () => {
  it('unregisters when the call is cancelled while the stream is parked', async () => {
    const registry = new ConnectionRegistry();
    const { servicer, authContext } = buildServicer({
      registry: registry as unknown as AgentServicerDeps['registry'],
    });
    authContext.subject = dev('dev-1');

    let cancelCb: (() => void) | undefined;
    const context: ServicerContextLike = {
      abort: (async () => {
        throw new Error('unexpected abort');
      }) as ServicerContextLike['abort'],
      peer: () => 'ipv4:127.0.0.1:0',
      onCancelled: (cb) => {
        cancelCb = cb;
      },
    };

    const iterator = servicer.OpenSession(regReq({ deviceId: 'dev-1' }), context)[Symbol.asyncIterator]();

    const first = await iterator.next();
    expect(first.done).toBe(false);
    expect(registry.isConnected('dev-1')).toBe(true);
    expect(cancelCb).toBeDefined();

    const topology = await iterator.next();
    expect(topology.done).toBe(false);

    const parked = iterator.next();
    cancelCb!();
    const after = await parked;

    expect(after.done).toBe(true);
    expect(registry.isConnected('dev-1')).toBe(false);
  });
});

describe('AgentServicer.OpenSession — session lifecycle', () => {
  it("sends the zone controller's expected agent version first, then topology, then queued work, and unregisters on close", async () => {
    const registry = new ConnectionRegistry();
    const { servicer, authContext } = buildServicer({
      registry: registry as unknown as AgentServicerDeps['registry'],
      buildSessionAcceptedMessage: (a) => ({ sessionAccepted: a }),
    });
    authContext.subject = dev('dev-happy');
    const { context } = abortContext();

    const iterator = servicer
      .OpenSession(regReq({ deviceId: 'dev-happy', agentVersion: '1.0.0' }), context)
      [Symbol.asyncIterator]();

    const accepted = await iterator.next();
    expect(accepted.done).toBe(false);
    expect(accepted.value).toMatchObject({ sessionAccepted: { agentVersion: '2.5.0' } });
    expect(accepted.value).not.toMatchObject({ sessionAccepted: { agentVersion: '1.0.0' } });
    expect(registry.isConnected('dev-happy')).toBe(true);

    const topology = await iterator.next();
    expect(topology.value).toEqual({ topologyUpdate: expect.anything() });

    const work = { workRequest: { workId: 'w-1', operation: 'agent.upgrade' } };
    registry.get('dev-happy')!.queue.putNowait(work);
    expect(await iterator.next()).toEqual({ value: work, done: false });

    await iterator.return?.();
    expect(registry.isConnected('dev-happy')).toBe(false);
  });

  it('still accepts the session with empty topology when the registry snapshot read fails', async () => {
    const registry = new ConnectionRegistry();
    const { servicer, authContext, logger } = buildServicer({
      registry: registry as unknown as AgentServicerDeps['registry'],
      zctrlRegistryReader: {
        getAllZctrlHostnames: vi.fn(async () => []),
        getZctrlRegistrySnapshot: vi.fn(async (): Promise<ZctrlSnapshot> => {
          throw new Error('redis down');
        }),
      },
      buildEndpoints,
      buildSessionAcceptedMessage: (a) => ({ sessionAccepted: a }),
    });
    authContext.subject = dev('dev-snap');
    const { context } = abortContext();
    context.metadata = (key) => (key === 'x-real-ip' ? ['10.0.0.5'] : []);
    let cancelCb: (() => void) | undefined;
    context.onCancelled = (cb) => {
      cancelCb = cb;
    };

    const iterator = servicer.OpenSession(regReq({ deviceId: 'dev-snap' }), context)[Symbol.asyncIterator]();

    const accepted = await iterator.next();
    expect(accepted.value).toMatchObject({ sessionAccepted: { topology: [] } });
    expect(logger.warning).toHaveBeenCalledWith(
      'SessionAccepted: failed to fetch zone controller topology: redis down',
    );
    expect(await iterator.next()).toEqual({
      value: { topologyUpdate: { bridges: [], hostsEntries: [] } },
      done: false,
    });

    const parked = iterator.next();
    const pending = Symbol('pending');
    const raced = await Promise.race([parked, new Promise((resolve) => setTimeout(() => resolve(pending), 20))]);
    expect(raced).toBe(pending);
    expect(registry.isConnected('dev-snap')).toBe(true);

    cancelCb!();
    expect((await parked).done).toBe(true);
    expect(registry.isConnected('dev-snap')).toBe(false);
  });

  it('aborts FAILED_PRECONDITION on a protocol_version mismatch before auth or registration', async () => {
    const registry = new ConnectionRegistry();
    const slideDeviceTtl = vi.fn(async () => true);
    const { servicer } = buildServicer({
      registry: registry as unknown as AgentServicerDeps['registry'],
      tokenService: { slideDeviceTtl, deviceTtlS: 3600 },
    });
    const { context, abort } = abortContext();
    const stream = servicer.OpenSession(
      { ...regReq({ deviceId: 'dev-bad' }), protocolVersion: PROTOCOL_VERSION + 1 },
      context,
    );
    await expect(drainSession(stream)).rejects.toBeInstanceOf(AbortError);
    expect(abort).toHaveBeenCalledOnce();
    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.FAILED_PRECONDITION);
    expect(abort.mock.calls[0][1]).toContain(`unsupported protocol_version ${PROTOCOL_VERSION + 1};`);
    expect(registry.isConnected('dev-bad')).toBe(false);
    expect(slideDeviceTtl).not.toHaveBeenCalled();
  });

  it('rejects an empty registration device_id from a device token', async () => {
    const registry = new ConnectionRegistry();
    const { servicer, authContext } = buildServicer({
      registry: registry as unknown as AgentServicerDeps['registry'],
    });
    authContext.subject = dev('real-dev');
    const { context, abort } = abortContext();
    await expect(drainSession(servicer.OpenSession(regReq({ deviceId: '' }), context))).rejects.toBeInstanceOf(
      AbortError,
    );
    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.PERMISSION_DENIED);
    expect(registry.size()).toBe(0);
  });

  it('slides the device token TTL once when a device session is accepted', async () => {
    const slideDeviceTtl = vi.fn(async () => true);
    const { servicer, authContext } = buildServicer({
      registry: new ConnectionRegistry() as unknown as AgentServicerDeps['registry'],
      tokenService: { slideDeviceTtl, deviceTtlS: 3600 },
    });
    authContext.subject = dev('dev-slide');
    const { context } = abortContext();

    const iterator = servicer.OpenSession(regReq({ deviceId: 'dev-slide' }), context)[Symbol.asyncIterator]();
    await iterator.next();
    expect(slideDeviceTtl).toHaveBeenCalledExactlyOnceWith('dev-slide');

    await iterator.return?.();
  });

  it('does not slide the TTL for a discovery session', async () => {
    const slideDeviceTtl = vi.fn(async () => true);
    const { servicer, authContext } = buildServicer({
      registry: new ConnectionRegistry() as unknown as AgentServicerDeps['registry'],
      tokenService: { slideDeviceTtl, deviceTtlS: 3600 },
    });
    authContext.subject = discovery();
    const { context } = abortContext();

    const iterator = servicer.OpenSession(regReq({ deviceId: NIL_DEVICE_ID }), context)[Symbol.asyncIterator]();
    const accepted = await iterator.next();
    expect(accepted.done).toBe(false);
    expect(accepted.value).toHaveProperty('sessionAccepted');
    expect(slideDeviceTtl).not.toHaveBeenCalled();

    await iterator.return?.();
  });
});

describe('AgentServicer.OpenSession — zone controller subjects and the session-live hook', () => {
  const ZCTRL_ID = 'f0f0f0f0-1111-2222-3333-444444444444';

  async function flushFireAndForget(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  it('registers a zone controller under its UUID and fires onSessionLive without device-only side effects', async () => {
    const registry = new ConnectionRegistry();
    const onSessionLive = vi.fn(async () => undefined);
    const maybeEnqueueCollectionOnRegister = vi.fn(async () => undefined);
    const slideDeviceTtl = vi.fn(async () => true);
    const { servicer, authContext } = buildServicer({
      registry: registry as unknown as AgentServicerDeps['registry'],
      onSessionLive,
      maybeEnqueueCollectionOnRegister,
      tokenService: { slideDeviceTtl, deviceTtlS: 3600 },
    });
    authContext.subject = zctrl(ZCTRL_ID);
    const { context, abort } = abortContext();

    const iterator = servicer
      .OpenSession(regReq({ deviceId: ZCTRL_ID, agentVersion: '9.9.9' }), context)
      [Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.done).toBe(false);
    expect(abort).not.toHaveBeenCalled();
    expect(registry.isConnected(ZCTRL_ID)).toBe(true);

    await flushFireAndForget();
    expect(onSessionLive).toHaveBeenCalledExactlyOnceWith({
      deviceId: ZCTRL_ID,
      subjectKind: 'bridge',
      agentVersion: '9.9.9',
    });
    // Hardware collection and device-token sliding are device-agent concerns.
    expect(maybeEnqueueCollectionOnRegister).not.toHaveBeenCalled();
    expect(slideDeviceTtl).not.toHaveBeenCalled();

    await iterator.return?.();
  });

  it('forwards the nomad_certs_present and netbird_connected facts to onSessionLive only when the agent set them', async () => {
    for (const sent of [
      { nomadCertsPresent: false },
      { nomadCertsPresent: true },
      { netbirdConnected: false },
      { nomadCertsPresent: true, netbirdConnected: true },
      {},
    ] satisfies Partial<AgentRegistrationRequest>[]) {
      const registry = new ConnectionRegistry();
      const onSessionLive = vi.fn(async (_event: SessionLiveEvent) => undefined);
      const { servicer, authContext } = buildServicer({
        registry: registry as unknown as AgentServicerDeps['registry'],
        onSessionLive,
      });
      authContext.subject = zctrl(ZCTRL_ID);
      const { context } = abortContext();

      const iterator = servicer.OpenSession(regReq({ deviceId: ZCTRL_ID, ...sent }), context)[Symbol.asyncIterator]();
      await iterator.next();
      await flushFireAndForget();
      expect(onSessionLive).toHaveBeenCalledExactlyOnceWith({
        deviceId: ZCTRL_ID,
        subjectKind: 'bridge',
        agentVersion: '1.0.0',
        ...sent,
      });
      const event = onSessionLive.mock.calls[0]![0]!;
      expect('nomadCertsPresent' in event).toBe('nomadCertsPresent' in sent);
      expect('netbirdConnected' in event).toBe('netbirdConnected' in sent);
      await iterator.return?.();
    }
  });

  it('accepts a registration that carries the firewall status fields and does not forward them', async () => {
    const registry = new ConnectionRegistry();
    const onSessionLive = vi.fn(async (_event: SessionLiveEvent) => undefined);
    const { servicer, authContext } = buildServicer({
      registry: registry as unknown as AgentServicerDeps['registry'],
      onSessionLive,
    });
    authContext.subject = zctrl(ZCTRL_ID);
    const { context } = abortContext();
    const request = {
      ...regReq({ deviceId: ZCTRL_ID }),
      firewallState: 3,
      firewallFailure: 2,
      firewallRulesetDigest: 'a'.repeat(64),
    };

    const iterator = servicer.OpenSession(request, context)[Symbol.asyncIterator]();
    await iterator.next();
    await flushFireAndForget();
    expect(onSessionLive).toHaveBeenCalledExactlyOnceWith({
      deviceId: ZCTRL_ID,
      subjectKind: 'bridge',
      agentVersion: '1.0.0',
    });
    await iterator.return?.();
  });

  it('rejects a zone controller registering as a device_id other than its UUID', async () => {
    const { servicer, authContext } = buildServicer();
    authContext.subject = zctrl(ZCTRL_ID);
    const { context, abort } = abortContext();
    const stream = servicer.OpenSession(regReq({ deviceId: 'someone-else' }), context);
    await expect(drainSession(stream)).rejects.toBeInstanceOf(AbortError);
    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.PERMISSION_DENIED);
    expect(abort.mock.calls[0][1]).toContain(`bridge_id=${ZCTRL_ID}`);
  });

  it('fires onSessionLive for device subjects too, alongside the collection enqueue', async () => {
    const registry = new ConnectionRegistry();
    const onSessionLive = vi.fn(async () => undefined);
    const maybeEnqueueCollectionOnRegister = vi.fn(async () => undefined);
    const { servicer, authContext } = buildServicer({
      registry: registry as unknown as AgentServicerDeps['registry'],
      onSessionLive,
      maybeEnqueueCollectionOnRegister,
    });
    authContext.subject = dev('dev-1');
    const { context } = abortContext();

    const iterator = servicer.OpenSession(regReq({ deviceId: 'dev-1' }), context)[Symbol.asyncIterator]();
    await iterator.next();
    await flushFireAndForget();
    expect(onSessionLive).toHaveBeenCalledExactlyOnceWith({
      deviceId: 'dev-1',
      subjectKind: 'device',
      agentVersion: '1.0.0',
    });
    expect(maybeEnqueueCollectionOnRegister).toHaveBeenCalledExactlyOnceWith('dev-1');

    await iterator.return?.();
  });

  it('logs a warning and keeps the stream alive when onSessionLive rejects', async () => {
    const registry = new ConnectionRegistry();
    const onSessionLive = vi.fn(async () => {
      throw new Error('setup delivery exploded');
    });
    const { servicer, authContext, logger } = buildServicer({
      registry: registry as unknown as AgentServicerDeps['registry'],
      onSessionLive,
    });
    authContext.subject = zctrl(ZCTRL_ID);
    const { context } = abortContext();

    const iterator = servicer.OpenSession(regReq({ deviceId: ZCTRL_ID }), context)[Symbol.asyncIterator]();
    const first = await iterator.next();
    const second = await iterator.next();
    expect(first.done).toBe(false);
    expect(second.done).toBe(false);
    await flushFireAndForget();
    expect(registry.isConnected(ZCTRL_ID)).toBe(true);
    const warned = logger.warning.mock.calls.map((call) => String(call[0]));
    expect(warned.some((msg) => msg.includes('on-session-live hook failed') && msg.includes(ZCTRL_ID))).toBe(true);

    await iterator.return?.();
  });
});

describe('AgentServicer — zone controller subjects on the work-reporting RPCs', () => {
  const ZCTRL_ID = 'f0f0f0f0-1111-2222-3333-444444444444';

  it('ReportResult accepts a zone controller whose work_id meta names its UUID', async () => {
    const publisher = makePublisher({
      'w-b1': { device_id: ZCTRL_ID, operation: 'setup.deliverZoneFacts' },
    });
    const { servicer, authContext } = buildServicer({ publisher });
    authContext.subject = zctrl(ZCTRL_ID);
    const { context, abort } = abortContext();
    const ack = await servicer.ReportResult(workResponseReq({ workId: 'w-b1' }), context);
    expect(ack).toEqual({});
    expect(abort).not.toHaveBeenCalled();
    expect(publisher.publishResult).toHaveBeenCalledOnce();
  });

  it('ReportResult rejects a zone controller reporting against another peer\u2019s work_id', async () => {
    const publisher = makePublisher({
      'w-b1': { device_id: 'some-device', operation: 'setup.deliverZoneFacts' },
    });
    const { servicer, authContext } = buildServicer({ publisher });
    authContext.subject = zctrl(ZCTRL_ID);
    const { context, abort } = abortContext();
    await expect(servicer.ReportResult(workResponseReq({ workId: 'w-b1' }), context)).rejects.toBeInstanceOf(
      AbortError,
    );
    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.PERMISSION_DENIED);
    expect(publisher.publishResult).not.toHaveBeenCalled();
  });

  it('RenewToken slides the zone controller token through the host token port', async () => {
    const slideDeviceTtl = vi.fn(async () => true);
    const { servicer, authContext } = buildServicer({ tokenService: { slideDeviceTtl, deviceTtlS: 1234 } });
    authContext.subject = zctrl(ZCTRL_ID);
    const { context, abort } = abortContext();
    const ack = await servicer.RenewToken({}, context);
    expect(abort).not.toHaveBeenCalled();
    expect(slideDeviceTtl).toHaveBeenCalledExactlyOnceWith(ZCTRL_ID);
    expect(ack).toEqual({ newExpiresInS: 1234 });
  });

  it('ReportLogs stays device-only and rejects a zone controller subject', async () => {
    const { servicer, authContext } = buildServicer();
    authContext.subject = zctrl(ZCTRL_ID);
    const { context, abort } = abortContext();
    await expect(servicer.ReportLogs(logBatchReq(ZCTRL_ID, []), context)).rejects.toBeInstanceOf(AbortError);
    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.PERMISSION_DENIED);
  });
});

describe('AgentServicer.OpenSession — live session marker', () => {
  const DISCOVERY_MAC = 'aa:bb:cc:dd:ee:01';

  function sessionContext(): ServicerContextLike {
    const { context } = abortContext();
    context.peer = () => 'ipv4:10.0.1.50:41234';
    return context;
  }

  it('records the discovery token mac and the peer ip once the discovery session registers', async () => {
    const registry = new ConnectionRegistry();
    const registeredAtRecord: boolean[] = [];
    const recordLiveSession = vi.fn(async (_discoveryId: string, _peerIp: string | null) => {
      registeredAtRecord.push(registry.isConnected(NIL_DEVICE_ID));
    });
    const { servicer, authContext } = buildServicer({
      registry: registry as unknown as AgentServicerDeps['registry'],
      recordLiveSession,
    });
    authContext.subject = discovery(DISCOVERY_MAC);

    const iterator = servicer
      .OpenSession(regReq({ deviceId: NIL_DEVICE_ID }), sessionContext())
      [Symbol.asyncIterator]();
    await iterator.next();

    expect(recordLiveSession).toHaveBeenCalledExactlyOnceWith(DISCOVERY_MAC, '10.0.1.50');
    expect(registeredAtRecord).toEqual([true]);

    await iterator.return?.();
  });

  it('records no live session for a device token', async () => {
    const registry = new ConnectionRegistry();
    const recordLiveSession = vi.fn(async () => undefined);
    const { servicer, authContext } = buildServicer({
      registry: registry as unknown as AgentServicerDeps['registry'],
      recordLiveSession,
    });
    authContext.subject = dev('dev-1');

    const iterator = servicer.OpenSession(regReq({ deviceId: 'dev-1' }), sessionContext())[Symbol.asyncIterator]();
    await iterator.next();

    expect(recordLiveSession).not.toHaveBeenCalled();

    await iterator.return?.();
  });

  it('still accepts the session when the live session marker write fails', async () => {
    const registry = new ConnectionRegistry();
    const { servicer, authContext, logger } = buildServicer({
      registry: registry as unknown as AgentServicerDeps['registry'],
      recordLiveSession: vi.fn(async () => {
        throw new Error('redis away');
      }),
      buildSessionAcceptedMessage: (args) => ({ sessionAccepted: args }),
    });
    authContext.subject = discovery(DISCOVERY_MAC);

    const iterator = servicer
      .OpenSession(regReq({ deviceId: NIL_DEVICE_ID }), sessionContext())
      [Symbol.asyncIterator]();
    const first = await iterator.next();

    expect(first).toMatchObject({ done: false, value: { sessionAccepted: { bridgeId: 'zctrl-test' } } });
    expect(logger.warning).toHaveBeenCalledWith(expect.stringContaining('redis away'));
    expect(registry.isConnected(NIL_DEVICE_ID)).toBe(true);

    await iterator.return?.();
  });

  it('records nothing when the discovery registration is refused', async () => {
    const recordLiveSession = vi.fn(async () => undefined);
    const { servicer, authContext } = buildServicer({ recordLiveSession });
    authContext.subject = discovery(DISCOVERY_MAC);

    await expect(
      drainSession(servicer.OpenSession(regReq({ deviceId: 'dev-1' }), sessionContext())),
    ).rejects.toBeInstanceOf(AbortError);
    expect(recordLiveSession).not.toHaveBeenCalled();
  });
});

describe('AgentServicer.OpenSession — device agent session events', () => {
  function sessionContext(peer = 'ipv4:10.0.1.60:41234'): ServicerContextLike {
    const { context } = abortContext();
    context.peer = () => peer;
    return context;
  }

  it('records open once the device session registers and close once it is unregistered', async () => {
    const registry = new ConnectionRegistry();
    const connectedAtRecord: Array<[string, boolean]> = [];
    const recordAgentSession = vi.fn(async (event: AgentSessionEvent) => {
      connectedAtRecord.push([event.kind, registry.isConnected('dev-1')]);
    });
    const { servicer, authContext } = buildServicer({
      registry: registry as unknown as AgentServicerDeps['registry'],
      recordAgentSession,
    });
    authContext.subject = { ...dev('dev-1'), bootId: 'boot-1', planId: 'plan-1' };

    const iterator = servicer.OpenSession(regReq({ deviceId: 'dev-1' }), sessionContext())[Symbol.asyncIterator]();
    await iterator.next();
    await iterator.return?.();

    expect(recordAgentSession.mock.calls.map(([event]) => event)).toEqual([
      { deviceId: 'dev-1', kind: 'open', peerIp: '10.0.1.60', bootId: 'boot-1', planId: 'plan-1' },
      { deviceId: 'dev-1', kind: 'close', peerIp: '10.0.1.60', bootId: 'boot-1', planId: 'plan-1' },
    ]);
    expect(connectedAtRecord).toEqual([
      ['open', true],
      ['close', false],
    ]);
  });

  it('records a rejected attempt against the token device when the registration names another device', async () => {
    const recordAgentSession = vi.fn(async () => undefined);
    const { servicer, authContext } = buildServicer({ recordAgentSession });
    authContext.subject = dev('dev-1');

    await expect(
      drainSession(servicer.OpenSession(regReq({ deviceId: 'dev-2' }), sessionContext())),
    ).rejects.toBeInstanceOf(AbortError);
    expect(recordAgentSession).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ deviceId: 'dev-1', kind: 'rejected', reason: 'device_mismatch' }),
    );
  });

  it('records a rejected attempt for an unsupported protocol version', async () => {
    const recordAgentSession = vi.fn(async () => undefined);
    const { servicer, authContext } = buildServicer({ recordAgentSession });
    authContext.subject = dev('dev-1');

    await expect(
      drainSession(servicer.OpenSession(regReq({ protocolVersion: PROTOCOL_VERSION + 1 }), sessionContext())),
    ).rejects.toBeInstanceOf(AbortError);
    expect(recordAgentSession).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ deviceId: 'dev-1', kind: 'rejected', reason: 'protocol_version' }),
    );
  });

  it('records a rejected attempt when an enforced peer binding refuses the caller', async () => {
    const recordAgentSession = vi.fn(async () => undefined);
    const { servicer, authContext } = buildServicer({
      recordAgentSession,
      sessionIntegrity: { mode: 'enforce', recheckS: 30, allowUnboundSessions: true },
    });
    authContext.subject = { ...dev('dev-1'), bootId: 'boot-1', peerIp: '10.0.0.5' };

    await expect(
      drainSession(servicer.OpenSession(regReq({ deviceId: 'dev-1' }), sessionContext('ipv4:10.0.0.9:5000'))),
    ).rejects.toBeInstanceOf(AbortError);
    expect(recordAgentSession).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ deviceId: 'dev-1', kind: 'rejected', peerIp: '10.0.0.9', reason: 'peer_mismatch' }),
    );
  });

  it('records nothing for discovery and zone controller subjects', async () => {
    const registry = new ConnectionRegistry();
    const recordAgentSession = vi.fn(async () => undefined);
    const { servicer, authContext } = buildServicer({
      registry: registry as unknown as AgentServicerDeps['registry'],
      recordAgentSession,
    });
    authContext.subject = discovery('aa:bb:cc:dd:ee:02');
    const discoveryIt = servicer
      .OpenSession(regReq({ deviceId: NIL_DEVICE_ID }), sessionContext())
      [Symbol.asyncIterator]();
    await discoveryIt.next();
    await discoveryIt.return?.();

    authContext.subject = zctrl('zc-1');
    const zctrlIt = servicer.OpenSession(regReq({ deviceId: 'zc-1' }), sessionContext())[Symbol.asyncIterator]();
    await zctrlIt.next();
    await zctrlIt.return?.();

    expect(recordAgentSession).not.toHaveBeenCalled();
  });

  it('keeps the session when the recorder fails', async () => {
    const registry = new ConnectionRegistry();
    const { servicer, authContext, logger } = buildServicer({
      registry: registry as unknown as AgentServicerDeps['registry'],
      recordAgentSession: vi.fn(async () => {
        throw new Error('redis away');
      }),
    });
    authContext.subject = dev('dev-1');

    const iterator = servicer.OpenSession(regReq({ deviceId: 'dev-1' }), sessionContext())[Symbol.asyncIterator]();
    expect((await iterator.next()).done).toBe(false);
    expect(registry.isConnected('dev-1')).toBe(true);
    expect(logger.warning).toHaveBeenCalledWith(expect.stringContaining('redis away'));

    await iterator.return?.();
  });
});

describe('AgentServicer.ReportResult — auth + work_id ownership', () => {
  it('rejects discovery subject with "device- or bridge-kind token required"', async () => {
    const { servicer, authContext } = buildServicer();
    authContext.subject = discovery();
    const { context, abort } = abortContext();
    await expect(servicer.ReportResult(workResponseReq({ workId: 'w-1' }), context)).rejects.toBeInstanceOf(AbortError);
    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.PERMISSION_DENIED);
    expect(abort.mock.calls[0][1]).toContain('device- or bridge-kind token required');
  });

  it('rejects when no subject is bound', async () => {
    const { servicer } = buildServicer();
    const { context, abort } = abortContext();
    await expect(servicer.ReportResult(workResponseReq({ workId: 'w-1' }), context)).rejects.toBeInstanceOf(AbortError);
    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.PERMISSION_DENIED);
  });

  it('accepts a valid device subject and publishes the result', async () => {
    const publisher = makePublisher({
      'w-1': { device_id: 'dev-ok', operation: 'agent.upgrade' },
    });
    const { servicer, authContext } = buildServicer({ publisher });
    authContext.subject = dev('dev-ok');
    const { context, abort } = abortContext();
    const ack = await servicer.ReportResult(workResponseReq({ workId: 'w-1' }), context);
    expect(ack).toEqual({});
    expect(abort).not.toHaveBeenCalled();
    expect(publisher.publishResult).toHaveBeenCalledOnce();
  });

  it('rejects when work_id was dispatched to a different device (F-11)', async () => {
    const publisher = makePublisher({
      'w-1': { device_id: 'device-B', operation: 'agent.upgrade' },
    });
    const { servicer, authContext } = buildServicer({ publisher });
    authContext.subject = dev('device-A');
    const { context, abort } = abortContext();
    await expect(servicer.ReportResult(workResponseReq({ workId: 'w-1' }), context)).rejects.toBeInstanceOf(AbortError);
    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.PERMISSION_DENIED);
    expect(publisher.publishResult).not.toHaveBeenCalled();
  });

  it('rejects when dispatch meta carries a present non-scalar object device_id (fail-closed)', async () => {
    const publisher = makePublisher({
      'w-1': { device_id: { x: 1 }, operation: 'agent.upgrade' },
    });
    const { servicer, authContext } = buildServicer({ publisher });
    authContext.subject = dev('device-A');
    const { context, abort } = abortContext();
    await expect(servicer.ReportResult(workResponseReq({ workId: 'w-1' }), context)).rejects.toBeInstanceOf(AbortError);
    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.PERMISSION_DENIED);
    expect(publisher.publishResult).not.toHaveBeenCalled();
  });

  it('rejects when dispatch meta carries a present non-scalar array device_id (fail-closed)', async () => {
    const publisher = makePublisher({
      'w-1': { device_id: ['x'], operation: 'agent.upgrade' },
    });
    const { servicer, authContext } = buildServicer({ publisher });
    authContext.subject = dev('device-A');
    const { context, abort } = abortContext();
    await expect(servicer.ReportResult(workResponseReq({ workId: 'w-1' }), context)).rejects.toBeInstanceOf(AbortError);
    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.PERMISSION_DENIED);
    expect(publisher.publishResult).not.toHaveBeenCalled();
  });

  it('without a session integrity policy, accepts an empty dispatch meta device_id (admin channel)', async () => {
    for (const emptyId of [{}, []] as unknown[]) {
      const publisher = makePublisher({
        'w-1': { device_id: emptyId, operation: 'agent.upgrade' },
      });
      const { servicer, authContext } = buildServicer({ publisher });
      authContext.subject = dev('device-A');
      const { context, abort } = abortContext();
      const ack = await servicer.ReportResult(workResponseReq({ workId: 'w-1' }), context);
      expect(ack).toEqual({});
      expect(abort).not.toHaveBeenCalled();
      expect(publisher.publishResult).toHaveBeenCalledOnce();
    }
  });

  it('without a session integrity policy, fails open when the dispatch-meta lookup throws (admin channel)', async () => {
    const publisher = makePublisher();
    publisher.getDispatchMeta.mockRejectedValueOnce(new Error('redis timeout'));
    const { servicer, authContext, logger } = buildServicer({ publisher });
    authContext.subject = dev('device-A');
    const { context, abort } = abortContext();

    const ack = await servicer.ReportResult(workResponseReq({ workId: 'w-1' }), context);

    expect(ack).toEqual({});
    expect(abort).not.toHaveBeenCalled();
    expect(publisher.publishResult).toHaveBeenCalledOnce();
    expect(logger.warning).toHaveBeenCalledWith(expect.stringMatching(/dispatch-meta lookup failed.*redis timeout/));
  });

  it('rejects when dispatch meta is missing (F-1 fail-closed)', async () => {
    const publisher = makePublisher();
    const { servicer, authContext } = buildServicer({ publisher });
    authContext.subject = dev('device-A');
    const { context, abort } = abortContext();
    await expect(servicer.ReportResult(workResponseReq({ workId: 'w-no-meta' }), context)).rejects.toBeInstanceOf(
      AbortError,
    );
    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.PERMISSION_DENIED);
    expect(publisher.publishResult).not.toHaveBeenCalled();
  });

  it('skips persistence for STATUS_ALREADY_IN_PROGRESS', async () => {
    const publisher = makePublisher({
      'w-aip': { device_id: 'dev-aip', operation: 'agent.upgrade' },
    });
    const { servicer, authContext } = buildServicer({ publisher });
    authContext.subject = dev('dev-aip');
    const { context, abort } = abortContext();
    const ack = await servicer.ReportResult(
      workResponseReq({ workId: 'w-aip', status: WorkResponseStatus.STATUS_ALREADY_IN_PROGRESS }),
      context,
    );
    expect(ack).toEqual({});
    expect(abort).not.toHaveBeenCalled();
    expect(publisher.publishResult).not.toHaveBeenCalled();
  });
});

describe('AgentServicer — work result session binding', () => {
  const integrity = (mode: 'observe' | 'enforce'): SessionIntegrityDeps => ({
    mode,
    recheckS: 30,
    allowUnboundSessions: true,
  });

  function contextFrom(peer: string): { context: ServicerContextLike; abort: Mock<(...args: any[]) => any> } {
    const base = abortContext();
    return { context: { ...base.context, peer: () => peer }, abort: base.abort };
  }

  function metaFor(extra: Record<string, unknown>): Record<string, unknown> {
    return { device_id: 'device-A', operation: 'x', ...extra };
  }

  it('observe: a lookup error logs WOULD REFUSE reason=meta_lookup_failed and publishes', async () => {
    const publisher = makePublisher();
    publisher.getDispatchMeta.mockRejectedValueOnce(new Error('redis timeout'));
    const { servicer, authContext, logger } = buildServicer({ publisher, sessionIntegrity: integrity('observe') });
    authContext.subject = dev('device-A');
    const { context, abort } = abortContext();

    expect(await servicer.ReportResult(workResponseReq({ workId: 'w-1' }), context)).toEqual({});

    expect(abort).not.toHaveBeenCalled();
    expect(publisher.publishResult).toHaveBeenCalledOnce();
    expect(logger.warning).toHaveBeenCalledWith(expect.stringMatching(/WOULD REFUSE reason=meta_lookup_failed/));
  });

  it('enforce: a lookup error aborts UNAVAILABLE and does not publish', async () => {
    const publisher = makePublisher();
    publisher.getDispatchMeta.mockRejectedValueOnce(new Error('redis timeout'));
    const { servicer, authContext, logger } = buildServicer({ publisher, sessionIntegrity: integrity('enforce') });
    authContext.subject = dev('device-A');
    const { context, abort } = abortContext();

    await expect(servicer.ReportResult(workResponseReq({ workId: 'w-1' }), context)).rejects.toBeInstanceOf(AbortError);

    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.UNAVAILABLE);
    expect(publisher.publishResult).not.toHaveBeenCalled();
    expect(logger.warning).toHaveBeenCalledWith(expect.stringMatching(/REFUSED reason=meta_lookup_failed/));
  });

  it.each([[''], [{}], [[]]] as unknown[][])(
    'enforce: an empty meta device_id %j aborts PERMISSION_DENIED',
    async (emptyId) => {
      const publisher = makePublisher({ 'w-1': { device_id: emptyId, operation: 'x' } });
      const { servicer, authContext, logger } = buildServicer({ publisher, sessionIntegrity: integrity('enforce') });
      authContext.subject = dev('device-A');
      const { context, abort } = abortContext();

      await expect(servicer.ReportResult(workResponseReq({ workId: 'w-1' }), context)).rejects.toBeInstanceOf(
        AbortError,
      );

      expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.PERMISSION_DENIED);
      expect(publisher.publishResult).not.toHaveBeenCalled();
      expect(logger.warning).toHaveBeenCalledWith(expect.stringMatching(/REFUSED reason=meta_device_empty/));
    },
  );

  it('enforce: meta peer_ip that differs from the caller address aborts PERMISSION_DENIED', async () => {
    const publisher = makePublisher({ 'w-1': metaFor({ session_id: 's1', peer_ip: '10.0.0.5' }) });
    const { servicer, authContext, logger } = buildServicer({ publisher, sessionIntegrity: integrity('enforce') });
    authContext.subject = dev('device-A');
    const { context, abort } = contextFrom('ipv4:10.0.0.9:5000');

    await expect(servicer.ReportResult(workResponseReq({ workId: 'w-1' }), context)).rejects.toBeInstanceOf(AbortError);

    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.PERMISSION_DENIED);
    expect(publisher.publishResult).not.toHaveBeenCalled();
    expect(logger.warning).toHaveBeenCalledWith(expect.stringMatching(/REFUSED reason=work_session_mismatch .*work_id=w-1/));
  });

  it('observe: meta peer_ip that differs from the caller address logs WOULD REFUSE and publishes', async () => {
    const publisher = makePublisher({ 'w-1': metaFor({ session_id: 's1', peer_ip: '10.0.0.5' }) });
    const { servicer, authContext, logger } = buildServicer({ publisher, sessionIntegrity: integrity('observe') });
    authContext.subject = dev('device-A');
    const { context, abort } = contextFrom('ipv4:10.0.0.9:5000');

    expect(await servicer.ReportResult(workResponseReq({ workId: 'w-1' }), context)).toEqual({});

    expect(abort).not.toHaveBeenCalled();
    expect(publisher.publishResult).toHaveBeenCalledOnce();
    expect(logger.warning).toHaveBeenCalledWith(expect.stringMatching(/WOULD REFUSE reason=work_session_mismatch/));
  });

  it('enforce: meta peer_ip equal to the caller address publishes', async () => {
    const publisher = makePublisher({ 'w-1': metaFor({ session_id: 's1', peer_ip: '10.0.0.5' }) });
    const { servicer, authContext } = buildServicer({ publisher, sessionIntegrity: integrity('enforce') });
    authContext.subject = dev('device-A');
    const { context, abort } = contextFrom('ipv4:10.0.0.5:5000');

    expect(await servicer.ReportResult(workResponseReq({ workId: 'w-1' }), context)).toEqual({});

    expect(abort).not.toHaveBeenCalled();
    expect(publisher.publishResult).toHaveBeenCalledOnce();
  });

  it('enforce: meta without session_id compares the device only and logs dispatch meta without session', async () => {
    const publisher = makePublisher({ 'w-1': metaFor({ peer_ip: '10.0.0.5' }) });
    const { servicer, authContext, logger } = buildServicer({ publisher, sessionIntegrity: integrity('enforce') });
    authContext.subject = dev('device-A');
    const { context, abort } = contextFrom('ipv4:10.0.0.9:5000');

    expect(await servicer.ReportResult(workResponseReq({ workId: 'w-1' }), context)).toEqual({});

    expect(abort).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(expect.stringMatching(/dispatch meta without session work_id=w-1/));
  });

  it('enforce: meta with peer_ip null skips the address compare', async () => {
    const publisher = makePublisher({ 'w-1': metaFor({ session_id: 's1', peer_ip: null }) });
    const { servicer, authContext } = buildServicer({ publisher, sessionIntegrity: integrity('enforce') });
    authContext.subject = dev('device-A');
    const { context, abort } = contextFrom('ipv4:10.0.0.9:5000');

    expect(await servicer.ReportResult(workResponseReq({ workId: 'w-1' }), context)).toEqual({});

    expect(abort).not.toHaveBeenCalled();
  });

  it('enforce: ReportProgress aborts on a peer address mismatch', async () => {
    const publisher = makePublisher({ 'w-1': metaFor({ session_id: 's1', peer_ip: '10.0.0.5' }) });
    const { servicer, authContext } = buildServicer({ publisher, sessionIntegrity: integrity('enforce') });
    authContext.subject = dev('device-A');
    const { context, abort } = contextFrom('ipv4:10.0.0.9:5000');

    await expect(servicer.ReportProgress(workProgressReq('w-1'), context)).rejects.toBeInstanceOf(AbortError);

    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.PERMISSION_DENIED);
    expect(publisher.publishProgress).not.toHaveBeenCalled();
  });

  it('enforce: ReportPartialResult aborts on a peer address mismatch', async () => {
    const publisher = makePublisher({ 'w-1': metaFor({ session_id: 's1', peer_ip: '10.0.0.5' }) });
    const { servicer, authContext } = buildServicer({ publisher, sessionIntegrity: integrity('enforce') });
    authContext.subject = dev('device-A');
    const { context, abort } = contextFrom('ipv4:10.0.0.9:5000');

    await expect(servicer.ReportPartialResult(partialResultReq({ workId: 'w-1' }), context)).rejects.toBeInstanceOf(
      AbortError,
    );

    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.PERMISSION_DENIED);
    expect(publisher.publishPartial).not.toHaveBeenCalled();
  });
});

describe('AgentServicer.ReportProgress — auth + ownership + best-effort persistence', () => {
  it('rejects discovery subject', async () => {
    const { servicer, authContext } = buildServicer();
    authContext.subject = discovery();
    const { context, abort } = abortContext();
    await expect(servicer.ReportProgress(workProgressReq('w-1'), context)).rejects.toBeInstanceOf(AbortError);
    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.PERMISSION_DENIED);
  });

  it('rejects when no subject is bound', async () => {
    const { servicer } = buildServicer();
    const { context, abort } = abortContext();
    await expect(servicer.ReportProgress(workProgressReq('w-1'), context)).rejects.toBeInstanceOf(AbortError);
    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.PERMISSION_DENIED);
  });

  it('accepts device subject', async () => {
    const publisher = makePublisher({
      'w-1': { device_id: 'dev-ok', operation: 'agent.upgrade' },
    });
    const { servicer, authContext } = buildServicer({ publisher });
    authContext.subject = dev('dev-ok');
    const { context, abort } = abortContext();
    const ack = await servicer.ReportProgress(workProgressReq('w-1'), context);
    expect(ack).toEqual({});
    expect(abort).not.toHaveBeenCalled();
    expect(publisher.publishProgress).toHaveBeenCalledOnce();
  });

  it('returns ack even when persistence raises (progress is best-effort)', async () => {
    const publisher = makePublisher({
      'w-prog': { device_id: 'dev-prog', operation: 'agent.upgrade' },
    });
    publisher.publishProgress = vi.fn(async () => {
      throw new Error('redis down');
    });
    const { servicer, authContext } = buildServicer({ publisher });
    authContext.subject = dev('dev-prog');
    const { context, abort } = abortContext();
    const ack = await servicer.ReportProgress(workProgressReq('w-prog'), context);
    expect(ack).toEqual({});
    expect(abort).not.toHaveBeenCalled();
  });

  it('rejects cross-device work_id', async () => {
    const publisher = makePublisher({
      'w-progress-B': { device_id: 'device-B', operation: 'benchmark.gpuBurn' },
    });
    const { servicer, authContext } = buildServicer({ publisher });
    authContext.subject = dev('device-A');
    const { context, abort } = abortContext();
    await expect(servicer.ReportProgress(workProgressReq('w-progress-B'), context)).rejects.toBeInstanceOf(AbortError);
    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.PERMISSION_DENIED);
  });
});

describe('AgentServicer.ReportPartialResult — auth + ownership + persistence', () => {
  it('rejects discovery subject', async () => {
    const { servicer, authContext } = buildServicer();
    authContext.subject = discovery();
    const { context, abort } = abortContext();
    await expect(servicer.ReportPartialResult(partialResultReq({ workId: 'w-1' }), context)).rejects.toBeInstanceOf(
      AbortError,
    );
    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.PERMISSION_DENIED);
  });

  it('rejects when no subject is bound', async () => {
    const { servicer } = buildServicer();
    const { context, abort } = abortContext();
    await expect(servicer.ReportPartialResult(partialResultReq({ workId: 'w-1' }), context)).rejects.toBeInstanceOf(
      AbortError,
    );
    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.PERMISSION_DENIED);
  });

  it('accepts a valid device subject and publishes the partial', async () => {
    const publisher = makePublisher({
      'w-1': { device_id: 'dev-ok', operation: 'agent.upgrade' },
    });
    const { servicer, authContext } = buildServicer({ publisher });
    authContext.subject = dev('dev-ok');
    const { context, abort } = abortContext();
    const ack = await servicer.ReportPartialResult(
      partialResultReq({ workId: 'w-1', unit: 'arch', data: '{"k":"v"}' }),
      context,
    );
    expect(ack).toEqual({});
    expect(abort).not.toHaveBeenCalled();
    expect(publisher.publishPartial).toHaveBeenCalledOnce();
  });

  it('rejects cross-device work_id', async () => {
    const publisher = makePublisher({
      'w-partial-B': { device_id: 'device-B', operation: 'collection.collectAll' },
    });
    const { servicer, authContext } = buildServicer({ publisher });
    authContext.subject = dev('device-A');
    const { context, abort } = abortContext();
    await expect(
      servicer.ReportPartialResult(partialResultReq({ workId: 'w-partial-B', unit: 'lscpu', data: '{}' }), context),
    ).rejects.toBeInstanceOf(AbortError);
    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.PERMISSION_DENIED);
  });
});

describe('AgentServicer.ReportLogs — auth + device_id check + entry cap', () => {
  it('rejects discovery subject', async () => {
    const { servicer, authContext } = buildServicer();
    authContext.subject = discovery();
    const { context, abort } = abortContext();
    await expect(servicer.ReportLogs(logBatchReq('dev-1', []), context)).rejects.toBeInstanceOf(AbortError);
    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.PERMISSION_DENIED);
    expect(abort.mock.calls[0][1]).toContain('device-kind token required');
  });

  it('rejects mismatched device_id (CLAIMED + AUTHED appear in abort msg)', async () => {
    const { servicer, authContext } = buildServicer();
    authContext.subject = dev('AUTHED');
    const { context, abort } = abortContext();
    await expect(servicer.ReportLogs(logBatchReq('CLAIMED', []), context)).rejects.toBeInstanceOf(AbortError);
    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.PERMISSION_DENIED);
    expect(abort.mock.calls[0][1]).toMatch(/CLAIMED.*AUTHED/);
  });

  it('accepts matching device_id with logs forwarded through the zone controller logger', async () => {
    const { servicer, authContext, logger } = buildServicer();
    authContext.subject = dev('dev-ok');
    const { context, abort } = abortContext();
    const entries: LogEntryRequest[] = [{ level: 'info', message: 'hello', fieldsJson: '' }];
    const ack = await servicer.ReportLogs(logBatchReq('dev-ok', entries), context);
    expect(ack).toEqual({});
    expect(abort).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledOnce();
  });

  it('forwards device id and agent trace correlation into the logger context', async () => {
    const { servicer, authContext, logger } = buildServicer();
    authContext.subject = dev('dev-ctx');
    const { context } = abortContext();
    const fieldsJson = JSON.stringify({
      app_class_name: 'dispatcher',
      job_id: 'j-1',
      trace_id: '0af7651916cd43dd8448eb211c80319c',
      span_id: 'b7ad6b7169203331',
    });
    await servicer.ReportLogs(logBatchReq('dev-ctx', [{ level: 'error', message: 'boom', fieldsJson }]), context);
    expect(logger.error).toHaveBeenCalledExactlyOnceWith('[agent device=dev-ctx] boom', {
      appClassName: 'dispatcher',
      jobId: 'j-1',
      appName: 'bridge-agent',
      deviceId: 'dev-ctx',
      traceId: '0af7651916cd43dd8448eb211c80319c',
      spanId: 'b7ad6b7169203331',
    });
  });

  it('accepts empty device_id in payload (identity from subject)', async () => {
    const { servicer, authContext } = buildServicer();
    authContext.subject = dev('dev-ok');
    const { context, abort } = abortContext();
    const ack = await servicer.ReportLogs(
      logBatchReq('', [{ level: 'info', message: 'hello', fieldsJson: '' }]),
      context,
    );
    expect(ack).toEqual({});
    expect(abort).not.toHaveBeenCalled();
  });

  it('emits warning for fields_json over cap; small entries parse normally (F-5)', async () => {
    const { servicer, authContext, logger } = buildServicer();
    authContext.subject = dev('dev-cap');
    const { context } = abortContext();

    const REPORTLOGS_MAX_FIELDS_JSON_BYTES = 64 * 1024;
    const huge = '{"x":"' + 'a'.repeat(REPORTLOGS_MAX_FIELDS_JSON_BYTES + 100) + '"}';
    const small = '{"job_id":"j-1"}';
    await servicer.ReportLogs(
      logBatchReq('dev-cap', [
        { level: 'info', message: 'huge', fieldsJson: huge },
        { level: 'info', message: 'small', fieldsJson: small },
      ]),
      context,
    );
    const warnings = logger.warning.mock.calls.map((c) => c[0] as string);
    expect(warnings.some((m) => m.includes('fields_json byte cap'))).toBe(true);
  });

  it('logs an entry whose level is an Object prototype key at info instead of failing the batch', async () => {
    const { servicer, authContext, logger } = buildServicer();
    authContext.subject = dev('dev-proto');
    const { context, abort } = abortContext();
    const ack = await servicer.ReportLogs(
      logBatchReq('dev-proto', [
        { level: 'constructor', message: 'ctor', fieldsJson: '' },
        { level: '__proto__', message: 'proto', fieldsJson: '' },
        { level: 'error', message: 'boom', fieldsJson: '' },
      ]),
      context,
    );
    expect(ack).toEqual({});
    expect(logger.info).toHaveBeenCalledTimes(2);
    expect(logger.error).toHaveBeenCalledOnce();
    expect(abort).not.toHaveBeenCalled();
  });
});

describe('AgentServicer.ReportTraces — auth + device_id check + byte cap + best-effort relay', () => {
  const traceBatch = (deviceId: string, bytes = 16): { deviceId: string; otlpTraces: Uint8Array } => ({
    deviceId,
    otlpTraces: new Uint8Array(bytes),
  });

  it('rejects discovery subject', async () => {
    const { servicer, authContext } = buildServicer();
    authContext.subject = discovery();
    const { context, abort } = abortContext();
    await expect(servicer.ReportTraces(traceBatch('dev-1'), context)).rejects.toBeInstanceOf(AbortError);
    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.PERMISSION_DENIED);
    expect(abort.mock.calls[0][1]).toContain('device-kind token required');
  });

  it('rejects mismatched device_id', async () => {
    const { servicer, authContext, traceRelay } = buildServicer();
    authContext.subject = dev('AUTHED');
    const { context, abort } = abortContext();
    await expect(servicer.ReportTraces(traceBatch('CLAIMED'), context)).rejects.toBeInstanceOf(AbortError);
    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.PERMISSION_DENIED);
    expect(abort.mock.calls[0][1]).toMatch(/CLAIMED.*AUTHED/);
    expect(traceRelay.forward).not.toHaveBeenCalled();
  });

  it('aborts RESOURCE_EXHAUSTED over the byte cap without forwarding', async () => {
    const { servicer, authContext, traceRelay } = buildServicer();
    authContext.subject = dev('dev-big');
    const { context, abort } = abortContext();
    await expect(servicer.ReportTraces(traceBatch('dev-big', 1024 * 1024 + 1), context)).rejects.toBeInstanceOf(
      AbortError,
    );
    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.RESOURCE_EXHAUSTED);
    expect(traceRelay.forward).not.toHaveBeenCalled();
  });

  it('drops and acks when the relay is disabled (zone controller telemetry off)', async () => {
    const { servicer, authContext, traceRelay } = buildServicer();
    traceRelay.isEnabled.mockReturnValue(false);
    authContext.subject = dev('dev-off');
    const { context, abort } = abortContext();
    const ack = await servicer.ReportTraces(traceBatch('dev-off'), context);
    expect(ack).toEqual({});
    expect(abort).not.toHaveBeenCalled();
    expect(traceRelay.forward).not.toHaveBeenCalled();
  });

  it('still acks when forwarding fails (down collector must not retry-storm agents)', async () => {
    const { servicer, authContext, traceRelay, logger } = buildServicer();
    traceRelay.forward.mockRejectedValue(new Error('collector unreachable'));
    authContext.subject = dev('dev-err');
    const { context, abort } = abortContext();
    const ack = await servicer.ReportTraces(traceBatch('dev-err'), context);
    expect(ack).toEqual({});
    expect(abort).not.toHaveBeenCalled();
    const warnings = logger.warning.mock.calls.map((c) => c[0] as string);
    expect(warnings.some((m) => m.includes('ReportTraces forward failed'))).toBe(true);
  });

  it('forwards the OTLP bytes verbatim on the happy path (empty device_id ok)', async () => {
    const { servicer, authContext, traceRelay } = buildServicer();
    authContext.subject = dev('dev-ok');
    const { context, abort } = abortContext();
    const batch = traceBatch('', 32);
    const ack = await servicer.ReportTraces(batch, context);
    expect(ack).toEqual({});
    expect(abort).not.toHaveBeenCalled();
    expect(traceRelay.forward).toHaveBeenCalledExactlyOnceWith(batch.otlpTraces);
  });
});

describe('AgentServicer.FetchBundle — auth + streaming + sha + artifact', () => {
  it('rejects discovery subject', async () => {
    const { servicer, authContext } = buildServicer();
    authContext.subject = discovery();
    const { context, abort } = abortContext();
    const stream = servicer.FetchBundle(bundleReq('a'.repeat(64)), context);
    await expect(drainSession(stream)).rejects.toBeInstanceOf(AbortError);
    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.PERMISSION_DENIED);
  });

  it('rejects when no subject is bound', async () => {
    const { servicer } = buildServicer();
    const { context, abort } = abortContext();
    const stream = servicer.FetchBundle(bundleReq('a'.repeat(64)), context);
    await expect(drainSession(stream)).rejects.toBeInstanceOf(AbortError);
    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.PERMISSION_DENIED);
  });

  it('streams a 200KiB bundle in 4 × 64KiB chunks', async () => {
    const bundleBytes = Buffer.alloc(200 * 1024, 0x78);
    const expectedSha = createHash('sha256').update(bundleBytes).digest('hex');
    const { servicer, authContext } = buildServicer({
      bundleConfig: { bundlePath: '/fake/main.js', unitPath: '/fake/unit' },
      readFile: async (path: string) => {
        if (path !== '/fake/main.js') throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return bundleBytes;
      },
    });
    authContext.subject = dev('dev-bundle');
    const { context, abort } = abortContext();
    const chunks: Uint8Array[] = [];
    for await (const c of servicer.FetchBundle(bundleReq(expectedSha), context)) {
      chunks.push((c as { data: Uint8Array }).data);
    }
    const assembled = Buffer.concat(chunks.map((c) => Buffer.from(c)));
    expect(assembled.equals(bundleBytes)).toBe(true);
    expect(chunks.length).toBe(4);
    expect(abort).not.toHaveBeenCalled();
  });

  it('rejects sha mismatch with NOT_FOUND', async () => {
    const bytes = Buffer.from('actual');
    const { servicer, authContext } = buildServicer({
      bundleConfig: { bundlePath: '/fake/main.js', unitPath: '/fake/unit' },
      readFile: async () => bytes,
    });
    authContext.subject = dev('dev-sha');
    const { context, abort } = abortContext();
    const stream = servicer.FetchBundle(bundleReq('0'.repeat(64)), context);
    await expect(drainSession(stream)).rejects.toBeInstanceOf(AbortError);
    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.NOT_FOUND);
  });

  it('rejects ARTIFACT_UNSPECIFIED with INVALID_ARGUMENT', async () => {
    const { servicer, authContext } = buildServicer();
    authContext.subject = dev('dev-artifact');
    const { context, abort } = abortContext();
    const stream = servicer.FetchBundle(bundleReq('a'.repeat(64), BundleArtifact.ARTIFACT_UNSPECIFIED), context);
    await expect(drainSession(stream)).rejects.toBeInstanceOf(AbortError);
    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.INVALID_ARGUMENT);
  });
});

describe('AgentServicer.RenewToken', () => {
  it('slides TTL on happy path and returns deviceTtlS', async () => {
    const tokenService = {
      slideDeviceTtl: vi.fn(async () => true),
      deviceTtlS: 12_345,
    };
    const { servicer, authContext } = buildServicer({ tokenService });
    authContext.subject = dev('dev-renew');
    const { context, abort } = abortContext();
    const ack = await servicer.RenewToken({}, context);
    expect(tokenService.slideDeviceTtl).toHaveBeenCalledWith('dev-renew');
    expect(ack.newExpiresInS).toBe(12_345);
    expect(abort).not.toHaveBeenCalled();
  });

  it('rejects a discovery subject with PERMISSION_DENIED', async () => {
    const { servicer, authContext } = buildServicer();
    authContext.subject = discovery();
    const { context, abort } = abortContext();
    await expect(servicer.RenewToken({}, context)).rejects.toBeInstanceOf(AbortError);
    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.PERMISSION_DENIED);
  });

  it('reports UNAUTHENTICATED when device-index record is missing', async () => {
    const tokenService = {
      slideDeviceTtl: vi.fn(async () => false),
      deviceTtlS: 3600,
    };
    const { servicer, authContext } = buildServicer({ tokenService });
    authContext.subject = dev('dev-gone');
    const { context, abort } = abortContext();
    await expect(servicer.RenewToken({}, context)).rejects.toBeInstanceOf(AbortError);
    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.UNAUTHENTICATED);
  });
});

describe('AgentServicer — peer address binding', () => {
  const integrity = (mode: 'observe' | 'enforce'): SessionIntegrityDeps => ({
    mode,
    recheckS: 30,
    allowUnboundSessions: true,
  });
  const bound = (deviceId: string, peerIp: string | null, bootId: string | null = 'boot-1'): DeviceSubject => ({
    ...dev(deviceId),
    bootId,
    peerIp,
  });

  function contextFrom(peer: string): { context: ServicerContextLike; abort: Mock<(...args: any[]) => any> } {
    const base = abortContext();
    return { context: { ...base.context, peer: () => peer }, abort: base.abort };
  }

  function openWith(mode: 'observe' | 'enforce' | undefined, subject: DeviceSubject, peer: string) {
    const registry = new ConnectionRegistry();
    const register = vi.spyOn(registry, 'register');
    const built = buildServicer({
      registry: registry as unknown as AgentServicerDeps['registry'],
      buildSessionAcceptedMessage: (a) => ({ sessionAccepted: a }),
      ...(mode === undefined ? {} : { sessionIntegrity: integrity(mode) }),
    });
    built.authContext.subject = subject;
    const { context, abort } = contextFrom(peer);
    const iterator = built.servicer.OpenSession(regReq({ deviceId: subject.deviceId }), context)[Symbol.asyncIterator]();
    return { ...built, register, abort, iterator };
  }

  it('OpenSession observe: a mismatch logs WOULD REFUSE reason=peer_mismatch and registers the session', async () => {
    const { iterator, register, logger } = openWith('observe', bound('dev-1', '10.0.0.5'), 'ipv4:10.0.0.9:5000');
    expect((await iterator.next()).done).toBe(false);
    expect(register).toHaveBeenCalledOnce();
    expect(logger.warning).toHaveBeenCalledWith(expect.stringMatching(/WOULD REFUSE reason=peer_mismatch/));
    await iterator.return?.();
  });

  it('OpenSession enforce: a mismatch aborts PERMISSION_DENIED before register', async () => {
    const { iterator, register, abort } = openWith('enforce', bound('dev-1', '10.0.0.5'), 'ipv4:10.0.0.9:5000');
    await expect(iterator.next()).rejects.toBeInstanceOf(AbortError);
    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.PERMISSION_DENIED);
    expect(register).not.toHaveBeenCalled();
  });

  it('OpenSession enforce: a matching address registers the session', async () => {
    const { iterator, register, abort } = openWith('enforce', bound('dev-1', '10.0.0.5'), 'ipv4:10.0.0.5:5000');
    expect((await iterator.next()).done).toBe(false);
    expect(register).toHaveBeenCalledOnce();
    expect(abort).not.toHaveBeenCalled();
    await iterator.return?.();
  });

  it('OpenSession: a device subject with no boot ID registers and logs WOULD REFUSE reason=unbound_session', async () => {
    const { iterator, register, logger } = openWith('enforce', bound('dev-1', null, null), 'ipv4:10.0.0.9:5000');
    expect((await iterator.next()).done).toBe(false);
    expect(register).toHaveBeenCalledOnce();
    expect(logger.warning).toHaveBeenCalledWith('WOULD REFUSE reason=unbound_session rpc=OpenSession device_id=dev-1');
    await iterator.return?.();
  });

  it('OpenSession: no policy writes no unbound_session line', async () => {
    const { iterator, logger } = openWith(undefined, bound('dev-1', null, null), 'ipv4:10.0.0.9:5000');
    expect((await iterator.next()).done).toBe(false);
    expect(logger.warning).not.toHaveBeenCalledWith(expect.stringMatching(/unbound_session/));
    await iterator.return?.();
  });

  it('RenewToken enforce: a device subject from a different address aborts PERMISSION_DENIED and does not slide', async () => {
    const tokenService = { slideDeviceTtl: vi.fn(async () => true), deviceTtlS: 3600 };
    const { servicer, authContext } = buildServicer({ tokenService, sessionIntegrity: integrity('enforce') });
    authContext.subject = bound('dev-1', '10.0.0.5');
    const { context, abort } = contextFrom('ipv4:10.0.0.9:5000');

    await expect(servicer.RenewToken({}, context)).rejects.toBeInstanceOf(AbortError);

    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.PERMISSION_DENIED);
    expect(tokenService.slideDeviceTtl).not.toHaveBeenCalled();
  });

  it('RenewToken observe: a device subject from a different address slides and logs WOULD REFUSE', async () => {
    const tokenService = { slideDeviceTtl: vi.fn(async () => true), deviceTtlS: 3600 };
    const { servicer, authContext, logger } = buildServicer({ tokenService, sessionIntegrity: integrity('observe') });
    authContext.subject = bound('dev-1', '10.0.0.5');
    const { context } = contextFrom('ipv4:10.0.0.9:5000');

    await servicer.RenewToken({}, context);

    expect(tokenService.slideDeviceTtl).toHaveBeenCalledWith('dev-1');
    expect(logger.warning).toHaveBeenCalledWith(expect.stringMatching(/WOULD REFUSE reason=peer_mismatch rpc=RenewToken/));
  });

  it('RenewToken enforce: a bootstrap subject from a different address aborts PERMISSION_DENIED and does not consume the bootstrap token', async () => {
    const tokenService = bootstrapTokenService();
    const { servicer, authContext } = buildServicer({ tokenService, sessionIntegrity: integrity('enforce') });
    authContext.subject = { ...bootstrap('device', 'dev-boot'), peerIp: '10.0.0.5', bootId: 'boot-1' };
    const { context, abort } = contextFrom('ipv4:10.0.0.9:5000');

    await expect(servicer.RenewToken({}, context)).rejects.toBeInstanceOf(AbortError);

    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.PERMISSION_DENIED);
    expect(tokenService.bootstrapExchange.consumeBootstrapHash).not.toHaveBeenCalled();
  });

  it('RenewToken: no policy keeps the present behavior', async () => {
    const tokenService = { slideDeviceTtl: vi.fn(async () => true), deviceTtlS: 3600 };
    const { servicer, authContext, logger } = buildServicer({ tokenService });
    authContext.subject = bound('dev-1', '10.0.0.5');
    const { context, abort } = contextFrom('ipv4:10.0.0.9:5000');

    const ack = await servicer.RenewToken({}, context);

    expect(ack.newExpiresInS).toBe(3600);
    expect(abort).not.toHaveBeenCalled();
    expect(logger.warning).not.toHaveBeenCalled();
  });
});

describe('AgentServicer.OpenSession — token recheck', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function openRechecked(mode: 'observe' | 'enforce', initial: SessionTokenState, withState = true) {
    vi.useFakeTimers();
    const registry = new ConnectionRegistry();
    const unregister = vi.spyOn(registry, 'unregister');
    const state = { value: initial };
    const tokenService = {
      slideDeviceTtl: vi.fn(async () => true),
      deviceTtlS: 3600,
      ...(withState ? { sessionTokenState: vi.fn(async (_subject: AuthSubject) => state.value) } : {}),
    };
    const built = buildServicer({
      registry: registry as unknown as AgentServicerDeps['registry'],
      tokenService,
      sessionIntegrity: { mode, recheckS: 30, allowUnboundSessions: true },
    });
    built.authContext.subject = dev('dev-1');
    const { context } = abortContext();
    const iterator = built.servicer.OpenSession(regReq({ deviceId: 'dev-1' }), context)[Symbol.asyncIterator]();
    return { ...built, registry, unregister, state, tokenService, iterator };
  }

  async function reachIdle(iterator: AsyncIterator<unknown>): Promise<void> {
    await iterator.next();
    await iterator.next();
  }

  it('observe: the stream ends inside one interval after the state turns revoked', async () => {
    const { iterator, state, unregister, logger } = openRechecked('observe', 'live');
    await reachIdle(iterator);
    state.value = 'revoked';
    const pending = iterator.next();
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await pending).done).toBe(true);
    expect(unregister).toHaveBeenCalledOnce();
    expect(logger.warning).toHaveBeenCalledWith('session ended reason=revoked device_id=dev-1');
  });

  it('enforce: the stream ends inside one interval after the state turns gone', async () => {
    const { iterator, state, unregister } = openRechecked('enforce', 'live');
    await reachIdle(iterator);
    state.value = 'gone';
    const pending = iterator.next();
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await pending).done).toBe(true);
    expect(unregister).toHaveBeenCalledOnce();
  });

  it('observe: a gone state keeps the stream and logs WOULD REFUSE reason=token_gone', async () => {
    const { iterator, state, registry, logger } = openRechecked('observe', 'live');
    await reachIdle(iterator);
    state.value = 'gone';
    const pending = iterator.next();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(registry.isConnected('dev-1')).toBe(true);
    expect(logger.warning).toHaveBeenCalledWith(
      'WOULD REFUSE reason=token_gone device_id=dev-1 cause=recheck',
    );
    registry.get('dev-1')!.cancelled.set();
    expect((await pending).done).toBe(true);
  });

  it('enforce: the stream ends inside one interval after the state turns expired', async () => {
    const { iterator, state, logger } = openRechecked('enforce', 'live');
    await reachIdle(iterator);
    state.value = 'expired';
    const pending = iterator.next();
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await pending).done).toBe(true);
    expect(logger.warning).toHaveBeenCalledWith(expect.stringMatching(/REFUSED reason=token_lifetime/));
  });

  it('observe: an expired state keeps the stream and logs WOULD REFUSE reason=token_lifetime', async () => {
    const { iterator, state, registry, logger } = openRechecked('observe', 'live');
    await reachIdle(iterator);
    state.value = 'expired';
    const pending = iterator.next();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(registry.isConnected('dev-1')).toBe(true);
    expect(logger.warning).toHaveBeenCalledWith(expect.stringMatching(/WOULD REFUSE reason=token_lifetime/));
    registry.get('dev-1')!.cancelled.set();
    expect((await pending).done).toBe(true);
  });

  it('a sessionTokenState error keeps the stream and logs a warning', async () => {
    const { iterator, tokenService, registry, logger } = openRechecked('enforce', 'live');
    await reachIdle(iterator);
    tokenService.sessionTokenState.mockRejectedValueOnce(new Error('redis down'));
    const pending = iterator.next();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(registry.isConnected('dev-1')).toBe(true);
    expect(logger.warning).toHaveBeenCalledWith(expect.stringMatching(/session token recheck failed .*redis down/));
    registry.get('dev-1')!.cancelled.set();
    expect((await pending).done).toBe(true);
  });

  it('no sessionTokenState on the token port: no timer', async () => {
    const { iterator, registry } = openRechecked('enforce', 'live', false);
    await reachIdle(iterator);
    const pending = iterator.next();
    expect(vi.getTimerCount()).toBe(0);
    registry.get('dev-1')!.cancelled.set();
    expect((await pending).done).toBe(true);
  });

  it('the timer is cleared when the stream ends', async () => {
    const { iterator, registry } = openRechecked('enforce', 'live');
    await reachIdle(iterator);
    const pending = iterator.next();
    expect(vi.getTimerCount()).toBe(1);
    registry.get('dev-1')!.cancelled.set();
    expect((await pending).done).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('AgentServicer.PhoneHome', () => {
  function phoneHomeReq(bootId = 'boot-1'): PhoneHomeRequestMsg {
    return { bootId };
  }

  it('rejects a non-device (discovery) subject with PERMISSION_DENIED', async () => {
    const { servicer, authContext } = buildServicer();
    authContext.subject = discovery();
    const { context, abort } = abortContext();
    await expect(servicer.PhoneHome(phoneHomeReq(), context)).rejects.toBeInstanceOf(AbortError);
    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.PERMISSION_DENIED);
    expect(abort.mock.calls[0][1]).toContain('device-kind token required');
  });

  it('rejects when no subject is bound with PERMISSION_DENIED', async () => {
    const { servicer } = buildServicer();
    const { context, abort } = abortContext();
    await expect(servicer.PhoneHome(phoneHomeReq(), context)).rejects.toBeInstanceOf(AbortError);
    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.PERMISSION_DENIED);
  });

  it('aborts with UNAVAILABLE when enqueuePhoneHome reports the queue is unavailable', async () => {
    const results = {
      enqueuePhoneHome: vi.fn(async () => false),
      writeCollectorToResultsCache: vi.fn(async () => ({ ok: true, kept: 1 })),
    };
    const { servicer, authContext } = buildServicer({ results });
    authContext.subject = dev('dev-ph');
    const { context, abort } = abortContext();
    await expect(servicer.PhoneHome(phoneHomeReq('boot-x'), context)).rejects.toBeInstanceOf(AbortError);
    expect(results.enqueuePhoneHome).toHaveBeenCalledWith({ deviceId: 'dev-ph', bootId: 'boot-x' });
    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.UNAVAILABLE);
    expect(abort.mock.calls[0][1]).toContain('phone-home enqueue failed');
  });

  it('returns an ack on a successful enqueue', async () => {
    const results = {
      enqueuePhoneHome: vi.fn(async () => true),
      writeCollectorToResultsCache: vi.fn(async () => ({ ok: true, kept: 1 })),
    };
    const { servicer, authContext } = buildServicer({ results });
    authContext.subject = dev('dev-ph');
    const { context, abort } = abortContext();
    const ack = await servicer.PhoneHome(phoneHomeReq('boot-ok'), context);
    expect(ack).toEqual({});
    expect(abort).not.toHaveBeenCalled();
    expect(results.enqueuePhoneHome).toHaveBeenCalledWith({ deviceId: 'dev-ph', bootId: 'boot-ok' });
  });

  it('rejects an over-length or control-char boot_id with INVALID_ARGUMENT before enqueue', async () => {
    const results = {
      enqueuePhoneHome: vi.fn(async () => true),
      writeCollectorToResultsCache: vi.fn(async () => ({ ok: true, kept: 1 })),
    };
    for (const bootId of ['', 'a'.repeat(129), 'boot\u0000id', 'boot\nid']) {
      const { servicer, authContext } = buildServicer({ results });
      authContext.subject = dev('dev-ph');
      const { context, abort } = abortContext();
      await expect(servicer.PhoneHome(phoneHomeReq(bootId), context)).rejects.toBeInstanceOf(AbortError);
      expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.INVALID_ARGUMENT);
    }
    expect(results.enqueuePhoneHome).not.toHaveBeenCalled();
  });
});

describe('AgentServicer._maybe_cache_collector_partial — corrupt dispatch-meta', () => {
  function collectorReq(workId: string): PartialResultRequest {
    return partialResultReq({ workId, unit: 'arch', data: '{"k":"v"}', status: PartialResultStatus.STATUS_SUCCESS });
  }

  function publisherReturning(meta: unknown): AgentServicerDeps['publisher'] {
    return {
      getDispatchMeta: vi.fn(async () => meta),
      publishResult: vi.fn(async () => undefined),
      publishProgress: vi.fn(async () => undefined),
      publishPartial: vi.fn(async () => undefined),
    } as unknown as AgentServicerDeps['publisher'];
  }

  function resultsMock(): AgentServicerDeps['results'] & {
    writeCollectorToResultsCache: Mock<(...args: any[]) => any>;
  } {
    return {
      enqueuePhoneHome: vi.fn(async () => true),
      writeCollectorToResultsCache: vi.fn(async () => ({ ok: true, kept: 1 })),
    };
  }

  it.each([
    ['a bare number', 5],
    ['a boolean', true],
  ])('throws on corrupt non-object meta (%s) instead of silently skipping the cache', async (_label, meta) => {
    const results = resultsMock();
    const { servicer } = buildServicer({ results });
    await expect(
      servicer._maybe_cache_collector_partial(collectorReq('w-corrupt'), publisherReturning(meta)),
    ).rejects.toBeInstanceOf(TypeError);
    expect(results.writeCollectorToResultsCache).not.toHaveBeenCalled();
  });

  it('still caches a well-formed collection.* partial', async () => {
    const results = resultsMock();
    const { servicer } = buildServicer({ results });
    const publisher = publisherReturning({ operation: 'collection.collectAll', device_id: 'dev-9' });
    await servicer._maybe_cache_collector_partial(collectorReq('w-ok'), publisher);
    expect(results.writeCollectorToResultsCache).toHaveBeenCalledWith({
      deviceId: 'dev-9',
      collector: 'arch',
      data: { k: 'v' },
    });
  });

  it('skips without throwing on an empty-object meta', async () => {
    const results = resultsMock();
    const { servicer } = buildServicer({ results });
    await expect(
      servicer._maybe_cache_collector_partial(collectorReq('w-empty'), publisherReturning({})),
    ).resolves.toBeUndefined();
    expect(results.writeCollectorToResultsCache).not.toHaveBeenCalled();
  });

  it.each([
    ['a number', 5],
    ['a boolean', true],
    ['an array', ['collection.x']],
    ['null', null],
  ])('throws TypeError on a present non-string operation (%s) without caching', async (_label, operation) => {
    const results = resultsMock();
    const { servicer } = buildServicer({ results });
    const publisher = publisherReturning({ operation, device_id: 'dev-9' });
    await expect(servicer._maybe_cache_collector_partial(collectorReq('w-badop'), publisher)).rejects.toBeInstanceOf(
      TypeError,
    );
    expect(results.writeCollectorToResultsCache).not.toHaveBeenCalled();
  });
});

describe('classifyCollectorPartial', () => {
  const SUCCESS = PartialResultStatus.STATUS_SUCCESS;
  const FAILURE = PartialResultStatus.STATUS_FAILURE;
  it('returns skip_non_success when status != success', () => {
    expect(classifyCollectorPartial(FAILURE, SUCCESS, 'arch', '{}')).toBe('skip_non_success');
  });
  it('returns skip_empty when unit or data is empty', () => {
    expect(classifyCollectorPartial(SUCCESS, SUCCESS, '', '{}')).toBe('skip_empty');
    expect(classifyCollectorPartial(SUCCESS, SUCCESS, 'arch', '')).toBe('skip_empty');
  });
  it('returns skip_bad_unit when unit fails the regex', () => {
    expect(classifyCollectorPartial(SUCCESS, SUCCESS, '1bad', '{}')).toBe('skip_bad_unit');
    expect(classifyCollectorPartial(SUCCESS, SUCCESS, 'BAD', '{}')).toBe('skip_bad_unit');
  });
  it('returns skip_bad_unit for a trailing newline (bad cache key / log injection)', () => {
    expect(classifyCollectorPartial(SUCCESS, SUCCESS, 'lsblk\n', '{}')).toBe('skip_bad_unit');
    expect(classifyCollectorPartial(SUCCESS, SUCCESS, 'lsblk\nx', '{}')).toBe('skip_bad_unit');
  });
  it('returns accept for well-formed unit + data', () => {
    expect(classifyCollectorPartial(SUCCESS, SUCCESS, 'architecture', '{}')).toBe('accept');
    expect(classifyCollectorPartial(SUCCESS, SUCCESS, 'lsblk', '{}')).toBe('accept');
  });
});

describe('NIL_DEVICE_ID constant', () => {
  it('is the canonical zero-UUID', () => {
    expect(NIL_DEVICE_ID).toBe('00000000-0000-0000-0000-000000000000');
  });
});

describe('AgentServicer — bootstrap subjects outside RenewToken', () => {
  async function expectDenied(call: (context: ServicerContextLike) => Promise<unknown>): Promise<void> {
    const { context, abort } = abortContext();
    await expect(call(context)).rejects.toBeInstanceOf(AbortError);
    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.PERMISSION_DENIED);
  }

  it.each(['device', 'discovery'] as const)('OpenSession rejects a %s-granting bootstrap subject', async (grants) => {
    const register = vi.fn();
    const { servicer, authContext } = buildServicer({
      registry: { register, unregister: vi.fn(async () => undefined) },
    });
    authContext.subject = bootstrap(grants, NIL_DEVICE_ID);
    await expectDenied((context) => drainSession(servicer.OpenSession(regReq({ deviceId: NIL_DEVICE_ID }), context)));
    expect(register).not.toHaveBeenCalled();
  });

  it('ReportResult rejects a bootstrap subject', async () => {
    const { servicer, authContext, publisher } = buildServicer();
    authContext.subject = bootstrap();
    await expectDenied((context) => servicer.ReportResult(workResponseReq({ workId: 'w-1' }), context));
    expect(publisher.publishResult).not.toHaveBeenCalled();
  });

  it('ReportProgress rejects a bootstrap subject', async () => {
    const { servicer, authContext } = buildServicer();
    authContext.subject = bootstrap();
    await expectDenied((context) => servicer.ReportProgress(workProgressReq('w-1'), context));
  });

  it('ReportPartialResult rejects a bootstrap subject', async () => {
    const { servicer, authContext } = buildServicer();
    authContext.subject = bootstrap();
    await expectDenied((context) => servicer.ReportPartialResult(partialResultReq({ workId: 'w-1' }), context));
  });

  it('ReportLogs rejects a bootstrap subject', async () => {
    const { servicer, authContext } = buildServicer();
    authContext.subject = bootstrap();
    await expectDenied((context) => servicer.ReportLogs(logBatchReq('dev-boot'), context));
  });

  it('ReportTraces rejects a bootstrap subject', async () => {
    const { servicer, authContext, traceRelay } = buildServicer();
    authContext.subject = bootstrap();
    await expectDenied((context) =>
      servicer.ReportTraces({ deviceId: 'dev-boot', otlpTraces: new Uint8Array(4) }, context),
    );
    expect(traceRelay.forward).not.toHaveBeenCalled();
  });

  it('PhoneHome rejects a bootstrap subject', async () => {
    const { servicer, authContext } = buildServicer();
    authContext.subject = bootstrap();
    await expectDenied((context) => servicer.PhoneHome({ bootId: 'boot-1' }, context));
  });

  it('FetchBundle rejects a bootstrap subject', async () => {
    const { servicer, authContext } = buildServicer();
    authContext.subject = bootstrap();
    await expectDenied((context) => drainSession(servicer.FetchBundle(bundleReq('a'.repeat(64)), context)));
  });
});

describe('AgentServicer.RenewToken — bootstrap exchange', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('consumes the bootstrap token and returns a rotated credential', async () => {
    const tokenService = bootstrapTokenService();
    const { servicer, authContext } = buildServicer({ tokenService });
    authContext.subject = bootstrap('device', 'dev-boot');
    const { context, abort } = abortContext();

    const ack = await servicer.RenewToken({}, context);

    expect(abort).not.toHaveBeenCalled();
    expect(tokenService.bootstrapExchange.consumeBootstrapHash).toHaveBeenCalledExactlyOnceWith('h'.repeat(64));
    expect(tokenService.bootstrapExchange.rotate).toHaveBeenCalledExactlyOnceWith('device', 'dev-boot', NO_BOOT_BINDING);
    expect(tokenService.slideDeviceTtl).not.toHaveBeenCalled();
    expect(ack).toEqual({ newExpiresInS: 86_400, credential: { token: 'fresh-token', expiresInS: 86_400 } });
  });

  it('carries the binding of the consumed bootstrap token to the exchanged token', async () => {
    const consumed: BootstrapSubject = {
      ...bootstrap('device', 'dev-boot'),
      bootId: 'boot-1',
      peerIp: '10.0.0.5',
      planId: 'plan-1',
    };
    const tokenService = bootstrapTokenService({
      consumeBootstrapHash: vi.fn(async (_h: string): Promise<BootstrapSubject | null> => consumed),
    });
    const { servicer, authContext } = buildServicer({ tokenService });
    authContext.subject = bootstrap('device', 'dev-boot');
    const { context } = abortContext();

    await servicer.RenewToken({}, context);

    expect(tokenService.bootstrapExchange.rotate).toHaveBeenCalledExactlyOnceWith('device', 'dev-boot', {
      bootId: 'boot-1',
      peerIp: '10.0.0.5',
      planId: 'plan-1',
    });
  });

  it('rotates the granted class from the consumed record', async () => {
    const tokenService = bootstrapTokenService({
      consumeBootstrapHash: vi.fn(
        async (_h: string): Promise<BootstrapSubject | null> => bootstrap('discovery', 'aa:bb:cc:dd:ee:ff'),
      ),
    });
    const { servicer, authContext } = buildServicer({ tokenService });
    authContext.subject = bootstrap('discovery', 'aa:bb:cc:dd:ee:ff');
    const { context } = abortContext();

    await servicer.RenewToken({}, context);

    expect(tokenService.bootstrapExchange.rotate).toHaveBeenCalledExactlyOnceWith('discovery', 'aa:bb:cc:dd:ee:ff', NO_BOOT_BINDING);
  });

  it('rejects a replayed bootstrap token with UNAUTHENTICATED and does not rotate', async () => {
    const tokenService = bootstrapTokenService({
      consumeBootstrapHash: vi.fn(async (_h: string): Promise<BootstrapSubject | null> => null),
    });
    const { servicer, authContext } = buildServicer({ tokenService });
    authContext.subject = bootstrap();
    const { context, abort } = abortContext();

    await expect(servicer.RenewToken({}, context)).rejects.toBeInstanceOf(AbortError);

    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.UNAUTHENTICATED);
    expect(tokenService.bootstrapExchange.rotate).not.toHaveBeenCalled();
  });

  it('only the first of two exchanges with the same token succeeds', async () => {
    let remaining = 1;
    const tokenService = bootstrapTokenService({
      consumeBootstrapHash: vi.fn(
        async (_h: string): Promise<BootstrapSubject | null> => (remaining-- > 0 ? bootstrap() : null),
      ),
    });
    const { servicer, authContext } = buildServicer({ tokenService });
    authContext.subject = bootstrap();

    const results = await Promise.allSettled([
      servicer.RenewToken({}, abortContext().context),
      servicer.RenewToken({}, abortContext().context),
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(tokenService.bootstrapExchange.rotate).toHaveBeenCalledOnce();
  });

  it('returns INTERNAL when consuming fails', async () => {
    const tokenService = bootstrapTokenService({
      consumeBootstrapHash: vi.fn(async (_h: string): Promise<BootstrapSubject | null> => {
        throw new Error('redis down');
      }),
    });
    const { servicer, authContext } = buildServicer({ tokenService });
    authContext.subject = bootstrap();
    const { context, abort } = abortContext();

    await expect(servicer.RenewToken({}, context)).rejects.toBeInstanceOf(AbortError);

    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.INTERNAL);
    expect(tokenService.bootstrapExchange.rotate).not.toHaveBeenCalled();
  });

  it('returns INTERNAL when rotation fails', async () => {
    const tokenService = bootstrapTokenService({
      rotate: vi.fn(async (_k: BootstrapSubject['grants'], _s: string): Promise<DeviceCredentialMsg> => {
        throw new Error('encryption key missing');
      }),
    });
    const { servicer, authContext } = buildServicer({ tokenService });
    authContext.subject = bootstrap();
    const { context, abort } = abortContext();

    await expect(servicer.RenewToken({}, context)).rejects.toBeInstanceOf(AbortError);

    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.INTERNAL);
    expect(tokenService.bootstrapExchange.rotate).toHaveBeenCalledOnce();
  });

  it('retries a transient rotate failure and returns the credential', async () => {
    vi.useFakeTimers();
    const rotate = vi
      .fn<(kind: BootstrapSubject['grants'], subjectId: string) => Promise<DeviceCredentialMsg>>()
      .mockRejectedValueOnce(new Error('lock contended'))
      .mockRejectedValueOnce(new Error('redis timeout'))
      .mockResolvedValue({ token: 'fresh-token', expiresInS: 86_400 });
    const tokenService = bootstrapTokenService({ rotate, isTransientRotateError: vi.fn((_error: unknown) => true) });
    const { servicer, authContext } = buildServicer({ tokenService });
    authContext.subject = bootstrap();
    const { context, abort } = abortContext();

    const pending = servicer.RenewToken({}, context);
    await vi.runAllTimersAsync();
    const ack = await pending;

    expect(abort).not.toHaveBeenCalled();
    expect(rotate).toHaveBeenCalledTimes(3);
    expect(ack).toEqual({ newExpiresInS: 86_400, credential: { token: 'fresh-token', expiresInS: 86_400 } });
  });

  it('gives up with INTERNAL after three transient rotate failures', async () => {
    vi.useFakeTimers();
    const rotate = vi
      .fn<(kind: BootstrapSubject['grants'], subjectId: string) => Promise<DeviceCredentialMsg>>()
      .mockRejectedValue(new Error('lock contended'));
    const tokenService = bootstrapTokenService({ rotate, isTransientRotateError: vi.fn((_error: unknown) => true) });
    const { servicer, authContext } = buildServicer({ tokenService });
    authContext.subject = bootstrap();
    const { context, abort } = abortContext();

    const outcome = expect(servicer.RenewToken({}, context)).rejects.toBeInstanceOf(AbortError);
    await vi.runAllTimersAsync();
    await outcome;

    expect(rotate).toHaveBeenCalledTimes(3);
    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.INTERNAL);
  });

  it('rejects a bootstrap subject with PERMISSION_DENIED when the host has no exchange port', async () => {
    const slideDeviceTtl = vi.fn(async () => true);
    const { servicer, authContext } = buildServicer({ tokenService: { slideDeviceTtl, deviceTtlS: 3600 } });
    authContext.subject = bootstrap();
    const { context, abort } = abortContext();

    await expect(servicer.RenewToken({}, context)).rejects.toBeInstanceOf(AbortError);

    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.PERMISSION_DENIED);
    expect(slideDeviceTtl).not.toHaveBeenCalled();
  });

  it('never logs the issued token', async () => {
    const tokenService = bootstrapTokenService();
    const { servicer, authContext, logger } = buildServicer({ tokenService });
    authContext.subject = bootstrap();

    await servicer.RenewToken({}, abortContext().context);

    const logged = [...logger.info.mock.calls, ...logger.warning.mock.calls, ...logger.debug.mock.calls].flat();
    expect(logged.some((entry) => String(entry).includes('fresh-token'))).toBe(false);
  });
});

describe('ConsoleStream', () => {
  const ZCTRL: ZctrlSubject = { kind: 'bridge', bridgeId: 'bridge-7', issuedAt: 1 };

  async function* frames(...bytes: number[][]): AsyncIterable<ConsoleFrameEnvelopeMsg> {
    for (const b of bytes) yield { frame: Uint8Array.from(b) };
  }

  async function drain(iterable: AsyncIterable<unknown>): Promise<unknown[]> {
    const out: unknown[] = [];
    for await (const item of iterable) out.push(item);
    return out;
  }

  it('aborts PERMISSION_DENIED for a device-kind token before consulting the relay port', async () => {
    const attach = vi.fn();
    const { servicer, authContext } = buildServicer({ consoleStream: { attach } });
    authContext.subject = { kind: 'device', deviceId: 'dev-1' } as DeviceSubject;
    const { context, abort } = abortContext();
    await expect(drain(servicer.ConsoleStream(frames([1]), context))).rejects.toBeInstanceOf(AbortError);
    expect(abort).toHaveBeenCalledWith(GrpcStatusCode.PERMISSION_DENIED, 'bridge-kind token required');
    expect(attach).not.toHaveBeenCalled();
  });

  it('aborts PERMISSION_DENIED for a discovery token', async () => {
    const { servicer, authContext } = buildServicer({ consoleStream: { attach: vi.fn() } });
    authContext.subject = { kind: 'discovery', discoveryId: 'disc-1' } as DiscoverySubject;
    const { context, abort } = abortContext();
    await expect(drain(servicer.ConsoleStream(frames(), context))).rejects.toBeInstanceOf(AbortError);
    expect(abort).toHaveBeenCalledWith(GrpcStatusCode.PERMISSION_DENIED, 'bridge-kind token required');
  });

  it('aborts UNIMPLEMENTED when the host injected no relay port', async () => {
    const { servicer, authContext } = buildServicer();
    authContext.subject = ZCTRL;
    const { context, abort } = abortContext();
    await expect(drain(servicer.ConsoleStream(frames([1]), context))).rejects.toBeInstanceOf(AbortError);
    expect(abort).toHaveBeenCalledWith(
      GrpcStatusCode.UNIMPLEMENTED,
      'console streams are not served by this channel host',
    );
  });

  it('hands the authenticated zone controller id, the inbound frames and the context to the injected port', async () => {
    const port: ConsoleStreamPort = {
      attach: vi.fn(async function* (args) {
        for await (const msg of args.inbound) {
          yield { frame: Uint8Array.from([...msg.frame, 0xff]) };
        }
      }),
    };
    const { servicer, authContext, logger } = buildServicer({ consoleStream: port });
    authContext.subject = ZCTRL;
    const { context, abort } = abortContext();
    const out = await drain(servicer.ConsoleStream(frames([1], [2]), context));
    expect(out).toEqual([{ frame: Uint8Array.from([1, 0xff]) }, { frame: Uint8Array.from([2, 0xff]) }]);
    expect(abort).not.toHaveBeenCalled();
    expect(port.attach).toHaveBeenCalledTimes(1);
    const args = (port.attach as Mock).mock.calls[0]![0] as { bridgeId: string; context: unknown };
    expect(args.bridgeId).toBe('bridge-7');
    expect(args.context).toBe(context);
    expect(logger.info).toHaveBeenCalledWith('console stream opened bridge_id=bridge-7');
    expect(logger.info).toHaveBeenCalledWith('console stream closed bridge_id=bridge-7');
  });

  it('logs the close even when the port throws mid-stream, and propagates the error', async () => {
    const port: ConsoleStreamPort = {
      // eslint-disable-next-line require-yield
      attach: async function* () {
        throw new Error('relay gone');
      },
    };
    const { servicer, authContext, logger } = buildServicer({ consoleStream: port });
    authContext.subject = ZCTRL;
    const { context } = abortContext();
    await expect(drain(servicer.ConsoleStream(frames(), context))).rejects.toThrow('relay gone');
    expect(logger.info).toHaveBeenCalledWith('console stream closed bridge_id=bridge-7');
  });
});

describe('AgentServicer — boot binding', () => {
  const integrity = (mode: 'observe' | 'enforce'): SessionIntegrityDeps => ({
    mode,
    recheckS: 30,
    allowUnboundSessions: true,
  });
  const bound = (deviceId: string, bootId: string | null, planId: string | null = null): DeviceSubject => ({
    ...dev(deviceId),
    bootId,
    peerIp: '10.0.0.5',
    planId,
  });
  const sameHost = (): { context: ServicerContextLike; abort: Mock<(...args: any[]) => any> } => {
    const base = abortContext();
    return { context: { ...base.context, peer: () => 'ipv4:10.0.0.5:5000' }, abort: base.abort };
  };

  it('OpenSession registers the session with the boot id and plan id of the token', async () => {
    const registry = new ConnectionRegistry();
    const register = vi.spyOn(registry, 'register');
    const { servicer, authContext } = buildServicer({
      registry: registry as unknown as AgentServicerDeps['registry'],
      buildSessionAcceptedMessage: (a) => ({ sessionAccepted: a }),
    });
    authContext.subject = bound('dev-1', 'boot-1', 'plan-1');
    const iterator = servicer.OpenSession(regReq({ deviceId: 'dev-1' }), sameHost().context)[Symbol.asyncIterator]();

    expect((await iterator.next()).done).toBe(false);

    expect(register).toHaveBeenCalledWith(
      'dev-1',
      expect.objectContaining({ bootId: 'boot-1', planId: 'plan-1' }),
    );
    await iterator.return?.();
  });

  it('enforce: a result for work dispatched to another boot aborts PERMISSION_DENIED', async () => {
    const publisher = makePublisher({
      'w-1': { device_id: 'dev-1', operation: 'x', session_id: 's1', peer_ip: '10.0.0.5', boot_id: 'boot-old' },
    });
    const { servicer, authContext, logger } = buildServicer({ publisher, sessionIntegrity: integrity('enforce') });
    authContext.subject = bound('dev-1', 'boot-new');
    const { context, abort } = sameHost();

    await expect(servicer.ReportResult(workResponseReq({ workId: 'w-1' }), context)).rejects.toBeInstanceOf(AbortError);

    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.PERMISSION_DENIED);
    expect(publisher.publishResult).not.toHaveBeenCalled();
    expect(logger.warning).toHaveBeenCalledWith(expect.stringMatching(/REFUSED reason=work_session_mismatch .*meta_boot=boot-old/));
  });

  it('observe: a result for work dispatched to another boot logs WOULD REFUSE and publishes', async () => {
    const publisher = makePublisher({
      'w-1': { device_id: 'dev-1', operation: 'x', session_id: 's1', peer_ip: '10.0.0.5', boot_id: 'boot-old' },
    });
    const { servicer, authContext, logger } = buildServicer({ publisher, sessionIntegrity: integrity('observe') });
    authContext.subject = bound('dev-1', 'boot-new');
    const { context, abort } = sameHost();

    expect(await servicer.ReportResult(workResponseReq({ workId: 'w-1' }), context)).toEqual({});

    expect(abort).not.toHaveBeenCalled();
    expect(publisher.publishResult).toHaveBeenCalledOnce();
    expect(logger.warning).toHaveBeenCalledWith(expect.stringMatching(/WOULD REFUSE reason=work_session_mismatch/));
  });

  it('enforce: a caller with no boot id is a mismatch against a meta boot id', async () => {
    const publisher = makePublisher({
      'w-1': { device_id: 'dev-1', operation: 'x', session_id: 's1', boot_id: 'boot-old' },
    });
    const { servicer, authContext } = buildServicer({ publisher, sessionIntegrity: integrity('enforce') });
    authContext.subject = bound('dev-1', null);
    const { context, abort } = sameHost();

    await expect(servicer.ReportResult(workResponseReq({ workId: 'w-1' }), context)).rejects.toBeInstanceOf(AbortError);

    expect(abort.mock.calls[0][0]).toBe(GrpcStatusCode.PERMISSION_DENIED);
  });

  it('enforce: meta without a boot id skips the boot compare', async () => {
    const publisher = makePublisher({
      'w-1': { device_id: 'dev-1', operation: 'x', session_id: 's1', peer_ip: '10.0.0.5' },
    });
    const { servicer, authContext } = buildServicer({ publisher, sessionIntegrity: integrity('enforce') });
    authContext.subject = bound('dev-1', 'boot-new');
    const { context, abort } = sameHost();

    expect(await servicer.ReportResult(workResponseReq({ workId: 'w-1' }), context)).toEqual({});

    expect(abort).not.toHaveBeenCalled();
  });

  it('enforce: a matching boot id publishes', async () => {
    const publisher = makePublisher({
      'w-1': { device_id: 'dev-1', operation: 'x', session_id: 's1', peer_ip: '10.0.0.5', boot_id: 'boot-new' },
    });
    const { servicer, authContext } = buildServicer({ publisher, sessionIntegrity: integrity('enforce') });
    authContext.subject = bound('dev-1', 'boot-new');
    const { context, abort } = sameHost();

    expect(await servicer.ReportResult(workResponseReq({ workId: 'w-1' }), context)).toEqual({});

    expect(abort).not.toHaveBeenCalled();
    expect(publisher.publishResult).toHaveBeenCalledOnce();
  });
});
