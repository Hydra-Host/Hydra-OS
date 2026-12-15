import { create } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../dispatch/dispatcher', () => ({
  dispatch: vi.fn().mockResolvedValue(undefined),
}));

import { setLogSink, type AgentConfig, type BufferedEntry } from '@repo/agent-channel-client';
import {
  FirewallFailure,
  FirewallState,
  HostsEntrySchema,
  ServerMessageSchema,
  SessionAcceptedSchema,
  TopologyUpdateSchema,
} from '@repo/agent-channel-client/gen/brokkr/agent/v1/agent_pb';
import { WorkRequestSchema, WorkResponse_Status } from '@repo/agent-channel-client/gen/brokkr/agent/v1/work_pb';
import { dispatch as mockDispatch } from '../../dispatch/dispatcher';
import { createOperationRegistry } from '../../dispatch/registry';
import { createResultReporter, type ResultReporter } from '../result-reporter';
import { runSession, type SessionRuntime } from '../session';

const AGENT_VERSION = '1.2.3-test';

const runtime: SessionRuntime = { agentVersion: AGENT_VERSION, registry: createOperationRegistry({}) };

function makeConfig(): AgentConfig {
  return {
    device_id: 'dev-drift',
    zone_id: '00000000-0000-4000-8000-000000000001',
    insecure: false,
    bridges: [{ address: 'test-bridge:443' }],
    auth: { token: 'test-token' },
    tls: { ca_bundle_path: '/nonexistent/ca.crt', reject_unauthorized: false },
    telemetry: { traces_enabled: false },
    agent: {
      heartbeat_interval_ms: 30_000,
      heartbeat_timeout_ms: 90_000,
      reconnect_backoff_initial_ms: 1_000,
      reconnect_backoff_max_ms: 60_000,
      work_timeout_default_ms: 300_000,
      max_concurrent_dispatches: 96,
      token_renew_interval_ms: 3_600_000,
      keepalive_interval_ms: 15_000,
      keepalive_timeout_ms: 5_000,
      keepalive_without_calls: true,
      rpc_deadline_ms: 10_000,
      log_level: 'info',
      collection_snapshot_path: '/tmp/hydraos-test-snapshots',
    },
  };
}

function makeStubReporter(): ResultReporter {
  return {
    reportResult: vi.fn().mockResolvedValue(undefined),
    reportProgress: vi.fn().mockResolvedValue(undefined),
    reportPartialResult: vi.fn().mockResolvedValue(undefined),
  };
}

function makeClientYieldingAccept(echoedVersion: string) {
  const stream = (async function* () {
    yield create(ServerMessageSchema, {
      kind: {
        case: 'sessionAccepted',
        value: create(SessionAcceptedSchema, {
          bridgeId: 'test-bridge-id',
          topology: [],
          agentVersion: echoedVersion,
        }),
      },
    });
  })();
  return {
    openSession: vi.fn().mockReturnValue(stream),
    fetchBundle: vi.fn(),
  };
}

describe('runSession SessionAccepted version drift', () => {
  let captured: BufferedEntry[];

  beforeEach(() => {
    captured = [];
    setLogSink((e) => captured.push(e));
  });

  afterEach(() => {
    setLogSink(null);
  });

  it('logs a warn entry when the echoed agent_version differs from AGENT_VERSION', async () => {
    const driftedVersion = `${AGENT_VERSION}-differs-for-test`;
    const client = makeClientYieldingAccept(driftedVersion);

    await runSession(
      client as unknown as Parameters<typeof runSession>[0],
      'https://test-bridge:443',
      makeConfig(),
      makeStubReporter(),
      { onRegistered: vi.fn(), onTopologyUpdate: vi.fn() },
      new AbortController().signal,
      runtime,
    );

    const driftWarns = captured.filter(
      (e) => e.log_level === 'warn' && e.message.startsWith('agent version drift detected'),
    );
    expect(driftWarns).toHaveLength(1);
    expect(driftWarns[0]!.message).toContain(`agent_version=${AGENT_VERSION}`);
    expect(driftWarns[0]!.message).toContain(`bridge_expected_version=${driftedVersion}`);
  });

  it('does not log a drift warn when versions match', async () => {
    const client = makeClientYieldingAccept(AGENT_VERSION);

    await runSession(
      client as unknown as Parameters<typeof runSession>[0],
      'https://test-bridge:443',
      makeConfig(),
      makeStubReporter(),
      { onRegistered: vi.fn(), onTopologyUpdate: vi.fn() },
      new AbortController().signal,
      runtime,
    );

    const driftWarns = captured.filter(
      (e) => e.log_level === 'warn' && e.message.startsWith('agent version drift detected'),
    );
    expect(driftWarns).toHaveLength(0);
  });

  it('does not log a drift warn when the zone controller echoes an empty string (pre-populated zone controllers)', async () => {
    const client = makeClientYieldingAccept('');

    await runSession(
      client as unknown as Parameters<typeof runSession>[0],
      'https://test-bridge:443',
      makeConfig(),
      makeStubReporter(),
      { onRegistered: vi.fn(), onTopologyUpdate: vi.fn() },
      new AbortController().signal,
      runtime,
    );

    const driftWarns = captured.filter(
      (e) => e.log_level === 'warn' && e.message.startsWith('agent version drift detected'),
    );
    expect(driftWarns).toHaveLength(0);
  });
});

describe('runSession registration facts', () => {
  async function registerWith(runtimeOverride: SessionRuntime) {
    const client = makeClientYieldingAccept(AGENT_VERSION);
    await runSession(
      client as unknown as Parameters<typeof runSession>[0],
      'https://test-bridge:443',
      makeConfig(),
      makeStubReporter(),
      { onRegistered: vi.fn(), onTopologyUpdate: vi.fn() },
      new AbortController().signal,
      runtimeOverride,
    );
    return client.openSession.mock.calls[0]![0] as { nomadCertsPresent?: boolean };
  }

  it('leaves nomad_certs_present unset when the runtime has no fact collector', async () => {
    const registration = await registerWith(runtime);
    expect(registration.nomadCertsPresent).toBeUndefined();
  });

  it('sends an explicit false (not unset) when the collector reports the files are absent', async () => {
    const registration = await registerWith({
      ...runtime,
      collectRegistrationFacts: async () => ({ nomadCertsPresent: false }),
    });
    expect(registration.nomadCertsPresent).toBe(false);
  });

  it('sends true when the collector reports the files are present', async () => {
    const registration = await registerWith({
      ...runtime,
      collectRegistrationFacts: async () => ({ nomadCertsPresent: true }),
    });
    expect(registration.nomadCertsPresent).toBe(true);
  });

  it('sends the netbird_connected fact only when the collector reports it', async () => {
    const connected = await registerWith({
      ...runtime,
      collectRegistrationFacts: async () => ({ nomadCertsPresent: true, netbirdConnected: true }),
    });
    const unknown = await registerWith({
      ...runtime,
      collectRegistrationFacts: async () => ({ nomadCertsPresent: true }),
    });
    expect(connected).toMatchObject({ netbirdConnected: true });
    expect(Reflect.get(unknown, 'netbirdConnected')).toBeUndefined();
  });

  describe('firewall fact', () => {
    const firewallOf = (registration: unknown) =>
      registration as { firewallState?: number; firewallFailure?: number; firewallRulesetDigest?: string };
    const DIGEST = 'a'.repeat(64);

    it('sends state and digest for an applied ruleset', async () => {
      const registration = firewallOf(
        await registerWith({
          ...runtime,
          collectRegistrationFacts: async () => ({ firewall: { state: 'applied', digest: DIGEST } }),
        }),
      );
      expect(registration).toMatchObject({ firewallState: FirewallState.APPLIED, firewallRulesetDigest: DIGEST });
      expect(registration.firewallFailure).toBeUndefined();
    });

    it('sends the failure reason, with and without a digest', async () => {
      const unusable = firewallOf(
        await registerWith({
          ...runtime,
          collectRegistrationFacts: async () => ({ firewall: { state: 'failed', failure: 'input_unusable' } }),
        }),
      );
      expect(unusable).toMatchObject({
        firewallState: FirewallState.FAILED,
        firewallFailure: FirewallFailure.INPUT_UNUSABLE,
      });
      expect(unusable.firewallRulesetDigest).toBeUndefined();
      const restore = firewallOf(
        await registerWith({
          ...runtime,
          collectRegistrationFacts: async () => ({
            firewall: { state: 'failed', failure: 'restore_failed', digest: DIGEST },
          }),
        }),
      );
      expect(restore).toMatchObject({ firewallFailure: FirewallFailure.RESTORE_FAILED, firewallRulesetDigest: DIGEST });
    });

    it('maps apply_failed to APPLY_FAILED and keeps the digest of the ruleset that should be enforced', async () => {
      const applyFailed = firewallOf(
        await registerWith({
          ...runtime,
          collectRegistrationFacts: async () => ({
            firewall: { state: 'failed', failure: 'apply_failed', digest: DIGEST },
          }),
        }),
      );
      expect(applyFailed).toMatchObject({
        firewallState: FirewallState.FAILED,
        firewallFailure: FirewallFailure.APPLY_FAILED,
        firewallRulesetDigest: DIGEST,
      });
    });

    it('sends none with no digest, and leaves every firewall field unset when nothing is collected', async () => {
      const none = firewallOf(
        await registerWith({ ...runtime, collectRegistrationFacts: async () => ({ firewall: { state: 'none' } }) }),
      );
      expect(none.firewallState).toBe(FirewallState.NONE);
      expect(none.firewallRulesetDigest).toBeUndefined();
      const untracked = firewallOf(await registerWith({ ...runtime, collectRegistrationFacts: async () => ({}) }));
      expect(untracked.firewallState).toBeUndefined();
      expect(untracked.firewallFailure).toBeUndefined();
    });
  });

  it('re-evaluates the collector on every session attempt', async () => {
    const collect = vi.fn(async () => ({ nomadCertsPresent: true }));
    const withCollector = { ...runtime, collectRegistrationFacts: collect };
    await registerWith(withCollector);
    await registerWith(withCollector);
    expect(collect).toHaveBeenCalledTimes(2);
  });

  it('registers without facts and warns when the collector throws', async () => {
    const captured: BufferedEntry[] = [];
    setLogSink((e) => captured.push(e));
    try {
      const registration = await registerWith({
        ...runtime,
        collectRegistrationFacts: async () => {
          throw new Error('stat exploded');
        },
      });
      expect(registration.nomadCertsPresent).toBeUndefined();
      expect(captured.some((e) => e.log_level === 'warn' && e.message.includes('registration fact probe'))).toBe(true);
    } finally {
      setLogSink(null);
    }
  });
});

describe('runSession onRegistered on session_accepted', () => {
  it('calls onRegistered once on sessionAccepted', async () => {
    const client = makeClientYieldingAccept(AGENT_VERSION);
    const onRegistered = vi.fn();

    await runSession(
      client as unknown as Parameters<typeof runSession>[0],
      'https://test-bridge:443',
      makeConfig(),
      makeStubReporter(),
      { onRegistered, onTopologyUpdate: vi.fn() },
      new AbortController().signal,
      runtime,
    );

    expect(onRegistered).toHaveBeenCalledTimes(1);
  });

  it('does not call onRegistered when the stream yields no sessionAccepted', async () => {
    const client = {
      openSession: vi.fn().mockReturnValue((async function* () {})()),
      fetchBundle: vi.fn(),
    };
    const onRegistered = vi.fn();

    await runSession(
      client as unknown as Parameters<typeof runSession>[0],
      'https://test-bridge:443',
      makeConfig(),
      makeStubReporter(),
      { onRegistered, onTopologyUpdate: vi.fn() },
      new AbortController().signal,
      runtime,
    );

    expect(onRegistered).not.toHaveBeenCalled();
  });
});

function makeClientYieldingWork(workRequest: ReturnType<typeof create<typeof WorkRequestSchema>>) {
  const stream = (async function* () {
    yield create(ServerMessageSchema, {
      kind: {
        case: 'sessionAccepted',
        value: create(SessionAcceptedSchema, {
          bridgeId: 'test-bridge-id',
          topology: [],
          agentVersion: AGENT_VERSION,
        }),
      },
    });
    yield create(ServerMessageSchema, {
      kind: { case: 'workRequest', value: workRequest },
    });
  })();
  return {
    openSession: vi.fn().mockReturnValue(stream),
    fetchBundle: vi.fn(),
  };
}

function makeClientThrowingConnectError(code: Code) {
  // eslint-disable-next-line require-yield -- generator throws before yielding by design (drives session.ts catch path)
  const stream = (async function* (): AsyncGenerator<ReturnType<typeof create<typeof ServerMessageSchema>>> {
    await Promise.resolve();
    throw new ConnectError('test error', code);
  })();
  return {
    openSession: vi.fn().mockReturnValue(stream),
    fetchBundle: vi.fn(),
  };
}

describe('runSession permanent-vs-transient classification', () => {
  it.each([
    ['Unauthenticated', Code.Unauthenticated, false],
    ['PermissionDenied', Code.PermissionDenied, false],
    ['NotFound', Code.NotFound, true],
    ['InvalidArgument', Code.InvalidArgument, true],
    ['FailedPrecondition', Code.FailedPrecondition, true],
    ['Unavailable', Code.Unavailable, false],
    ['DeadlineExceeded', Code.DeadlineExceeded, false],
  ])('classifies %s as permanent=%s', async (_name, code, expectPermanent) => {
    const client = makeClientThrowingConnectError(code);
    const result = await runSession(
      client as unknown as Parameters<typeof runSession>[0],
      'https://test-bridge:443',
      makeConfig(),
      makeStubReporter(),
      { onRegistered: vi.fn(), onTopologyUpdate: vi.fn() },
      new AbortController().signal,
      runtime,
    );
    expect(result.permanent).toBe(expectPermanent);
  });
});

function makeClientYieldingWorkThenCancel(
  workRequest: ReturnType<typeof create<typeof WorkRequestSchema>>,
  cancelWorkId: string,
) {
  const stream = (async function* () {
    yield create(ServerMessageSchema, {
      kind: {
        case: 'sessionAccepted',
        value: create(SessionAcceptedSchema, {
          bridgeId: 'test-bridge-id',
          topology: [],
          agentVersion: AGENT_VERSION,
        }),
      },
    });
    yield create(ServerMessageSchema, {
      kind: { case: 'workRequest', value: workRequest },
    });
    await Promise.resolve();
    yield create(ServerMessageSchema, {
      kind: { case: 'cancelWork', value: { workId: cancelWorkId, reason: 'saga_cancelled' } },
    });
  })();
  return {
    openSession: vi.fn().mockReturnValue(stream),
    fetchBundle: vi.fn(),
  };
}

describe('runSession cancelWork (F-13)', () => {
  beforeEach(() => {
    vi.mocked(mockDispatch).mockClear();
  });

  it('aborts the matching in-flight dispatch via the parent signal', async () => {
    let capturedSignal: AbortSignal | undefined;
    vi.mocked(mockDispatch).mockImplementation(async (_req, _send, opts) => {
      capturedSignal = opts?.parentSignal;
      await new Promise<void>((resolve) => {
        if (capturedSignal?.aborted) {
          resolve();
        } else {
          capturedSignal?.addEventListener('abort', () => resolve(), { once: true });
        }
      });
    });

    const work = create(WorkRequestSchema, {
      workId: 'w-cancel-target',
      operation: 'system.getArchitecture',
      input: new Uint8Array(),
    });
    const client = makeClientYieldingWorkThenCancel(work, 'w-cancel-target');

    await runSession(
      client as unknown as Parameters<typeof runSession>[0],
      'https://test-bridge:443',
      makeConfig(),
      makeStubReporter(),
      { onRegistered: vi.fn(), onTopologyUpdate: vi.fn() },
      new AbortController().signal,
      runtime,
    );

    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(true);
  });

  it('CAS-delete on dispatch finally: cancel + retry with same work_id keeps the new dispatch registered', async () => {
    const captured: AbortSignal[] = [];
    vi.mocked(mockDispatch).mockImplementation(async (_req, _send, opts) => {
      const sig = opts!.parentSignal!;
      captured.push(sig);
      await new Promise<void>((resolve) => {
        if (sig.aborted) {
          resolve();
        } else {
          sig.addEventListener('abort', () => resolve(), { once: true });
        }
      });
    });

    const work = create(WorkRequestSchema, {
      workId: 'w-race',
      operation: 'system.getArchitecture',
      input: new Uint8Array(),
    });

    const stream = (async function* () {
      yield create(ServerMessageSchema, {
        kind: {
          case: 'sessionAccepted',
          value: create(SessionAcceptedSchema, {
            bridgeId: 'test-bridge-id',
            topology: [],
            agentVersion: AGENT_VERSION,
          }),
        },
      });
      yield create(ServerMessageSchema, { kind: { case: 'workRequest', value: work } });
      await Promise.resolve();
      yield create(ServerMessageSchema, {
        kind: { case: 'cancelWork', value: { workId: 'w-race', reason: 'saga_cancelled' } },
      });
      await Promise.resolve();
      yield create(ServerMessageSchema, { kind: { case: 'workRequest', value: work } });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      yield create(ServerMessageSchema, {
        kind: { case: 'cancelWork', value: { workId: 'w-race', reason: 'saga_cancelled' } },
      });
    })();
    const client = { openSession: vi.fn().mockReturnValue(stream), fetchBundle: vi.fn() };

    await runSession(
      client as unknown as Parameters<typeof runSession>[0],
      'https://test-bridge:443',
      makeConfig(),
      makeStubReporter(),
      { onRegistered: vi.fn(), onTopologyUpdate: vi.fn() },
      new AbortController().signal,
      runtime,
    );

    expect(captured).toHaveLength(2);
    expect(captured[0]!.aborted).toBe(true);
    expect(captured[1]!.aborted).toBe(true);
  });

  it('cancel_work for unknown work_id is a no-op (debug log only)', async () => {
    vi.mocked(mockDispatch).mockResolvedValue(undefined);

    const work = create(WorkRequestSchema, {
      workId: 'w-already-finished',
      operation: 'system.getArchitecture',
      input: new Uint8Array(),
    });
    const client = makeClientYieldingWorkThenCancel(work, 'w-never-existed');

    const result = await runSession(
      client as unknown as Parameters<typeof runSession>[0],
      'https://test-bridge:443',
      makeConfig(),
      makeStubReporter(),
      { onRegistered: vi.fn(), onTopologyUpdate: vi.fn() },
      new AbortController().signal,
      runtime,
    );
    expect(result.permanent).toBe(false);
  });
});

describe('runSession workRequest timeout fallback', () => {
  beforeEach(() => {
    vi.mocked(mockDispatch).mockClear();
  });

  it('fills missing timeout_ms with config.agent.work_timeout_default_ms', async () => {
    const work = create(WorkRequestSchema, {
      workId: 'w-no-deadline',
      operation: 'system.getArchitecture',
      input: new Uint8Array(),
    });
    const client = makeClientYieldingWork(work);

    const config = makeConfig();
    await runSession(
      client as unknown as Parameters<typeof runSession>[0],
      'https://test-bridge:443',
      config,
      makeStubReporter(),
      { onRegistered: vi.fn(), onTopologyUpdate: vi.fn() },
      new AbortController().signal,
      runtime,
    );

    expect(mockDispatch).toHaveBeenCalledTimes(1);
    const zodReq = vi.mocked(mockDispatch).mock.calls[0]![0];
    expect(zodReq.timeout_ms).toBe(config.agent.work_timeout_default_ms);
  });

  it('fills zero-valued timeout_ms (proto3 default Duration) with config default', async () => {
    const work = create(WorkRequestSchema, {
      workId: 'w-zero-deadline',
      operation: 'system.getArchitecture',
      input: new Uint8Array(),
      deadline: { seconds: 0n, nanos: 0 },
    });
    const client = makeClientYieldingWork(work);

    const config = makeConfig();
    await runSession(
      client as unknown as Parameters<typeof runSession>[0],
      'https://test-bridge:443',
      config,
      makeStubReporter(),
      { onRegistered: vi.fn(), onTopologyUpdate: vi.fn() },
      new AbortController().signal,
      runtime,
    );

    expect(mockDispatch).toHaveBeenCalledTimes(1);
    const zodReq = vi.mocked(mockDispatch).mock.calls[0]![0];
    expect(zodReq.timeout_ms).toBe(config.agent.work_timeout_default_ms);
  });

  it('preserves an explicit zone controller-supplied timeout_ms', async () => {
    const work = create(WorkRequestSchema, {
      workId: 'w-with-deadline',
      operation: 'system.getArchitecture',
      input: new Uint8Array(),
      deadline: { seconds: 12n, nanos: 500_000_000 },
    });
    const client = makeClientYieldingWork(work);

    await runSession(
      client as unknown as Parameters<typeof runSession>[0],
      'https://test-bridge:443',
      makeConfig(),
      makeStubReporter(),
      { onRegistered: vi.fn(), onTopologyUpdate: vi.fn() },
      new AbortController().signal,
      runtime,
    );

    expect(mockDispatch).toHaveBeenCalledTimes(1);
    const zodReq = vi.mocked(mockDispatch).mock.calls[0]![0];
    expect(zodReq.timeout_ms).toBe(12_500);
  });
});

function makeClientYieldingWorks(works: ReturnType<typeof create<typeof WorkRequestSchema>>[]) {
  const stream = (async function* () {
    yield create(ServerMessageSchema, {
      kind: {
        case: 'sessionAccepted',
        value: create(SessionAcceptedSchema, { bridgeId: 'test-bridge-id', topology: [], agentVersion: AGENT_VERSION }),
      },
    });
    for (const work of works) {
      yield create(ServerMessageSchema, { kind: { case: 'workRequest', value: work } });
    }
  })();
  return { openSession: vi.fn().mockReturnValue(stream), fetchBundle: vi.fn() };
}

describe('runSession dispatch concurrency cap', () => {
  beforeEach(() => {
    vi.mocked(mockDispatch).mockClear();
  });

  function blockUntilAborted() {
    vi.mocked(mockDispatch).mockImplementation(async (_req, _send, opts) => {
      const sig = opts!.parentSignal!;
      if (sig.aborted) return;
      await new Promise<void>((resolve) => sig.addEventListener('abort', () => resolve(), { once: true }));
    });
  }

  it('throttles work beyond the cap with a THROTTLED failure and never dispatches it', async () => {
    blockUntilAborted();
    const works = ['w-1', 'w-2', 'w-3', 'w-4'].map((id) =>
      create(WorkRequestSchema, { workId: id, operation: 'system.getArchitecture', input: new Uint8Array() }),
    );
    const client = makeClientYieldingWorks(works);
    const reporter = makeStubReporter();
    const config = makeConfig();
    config.agent.max_concurrent_dispatches = 2;

    await runSession(
      client as unknown as Parameters<typeof runSession>[0],
      'https://test-bridge:443',
      config,
      reporter,
      { onRegistered: vi.fn(), onTopologyUpdate: vi.fn() },
      new AbortController().signal,
      runtime,
    );

    expect(mockDispatch).toHaveBeenCalledTimes(2);
    const dispatchedIds = vi.mocked(mockDispatch).mock.calls.map((c) => c[0].work_id);
    expect(dispatchedIds).toEqual(['w-1', 'w-2']);

    const throttled = vi.mocked(reporter.reportResult).mock.calls.map((c) => c[0]);
    expect(throttled).toHaveLength(2);
    for (const resp of throttled) {
      expect(resp.status).toBe(WorkResponse_Status.FAILURE);
      expect(resp.error?.code).toBe('THROTTLED');
    }
    expect(throttled.map((r) => r.workId)).toEqual(['w-3', 'w-4']);
  });

  it('counts a cancelled-but-still-tearing-down dispatch against the cap (no undercount)', async () => {
    let release!: () => void;
    const tearingDown = new Promise<void>((r) => {
      release = r;
    });
    vi.mocked(mockDispatch).mockImplementation(async () => {
      await tearingDown;
    });

    const w1 = create(WorkRequestSchema, {
      workId: 'w-1',
      operation: 'system.getArchitecture',
      input: new Uint8Array(),
    });
    const w2 = create(WorkRequestSchema, {
      workId: 'w-2',
      operation: 'system.getArchitecture',
      input: new Uint8Array(),
    });
    const stream = (async function* () {
      yield create(ServerMessageSchema, {
        kind: {
          case: 'sessionAccepted',
          value: create(SessionAcceptedSchema, { bridgeId: 'b', topology: [], agentVersion: AGENT_VERSION }),
        },
      });
      yield create(ServerMessageSchema, { kind: { case: 'workRequest', value: w1 } });
      yield create(ServerMessageSchema, {
        kind: { case: 'cancelWork', value: { workId: 'w-1', reason: 'cancelled' } },
      });
      yield create(ServerMessageSchema, { kind: { case: 'workRequest', value: w2 } });
    })();
    const client = { openSession: vi.fn().mockReturnValue(stream), fetchBundle: vi.fn() };
    const reporter = makeStubReporter();
    const config = makeConfig();
    config.agent.max_concurrent_dispatches = 1;

    await runSession(
      client as unknown as Parameters<typeof runSession>[0],
      'https://test-bridge:443',
      config,
      reporter,
      { onRegistered: vi.fn(), onTopologyUpdate: vi.fn() },
      new AbortController().signal,
      runtime,
    );

    expect(mockDispatch).toHaveBeenCalledTimes(1);
    const throttled = vi.mocked(reporter.reportResult).mock.calls.map((c) => c[0]);
    expect(throttled.map((r) => r.workId)).toEqual(['w-2']);
    expect(throttled[0]!.error?.code).toBe('THROTTLED');

    release();
  });
});

describe('runSession TopologyUpdate forwarding', () => {
  it('forwards hostsEntries from TopologyUpdate to the onTopologyUpdate callback', async () => {
    const stream = (async function* () {
      yield create(ServerMessageSchema, {
        kind: {
          case: 'sessionAccepted',
          value: create(SessionAcceptedSchema, {
            bridgeId: 'bridge-1',
            topology: [],
            agentVersion: AGENT_VERSION,
          }),
        },
      });
      yield create(ServerMessageSchema, {
        kind: {
          case: 'topologyUpdate',
          value: create(TopologyUpdateSchema, {
            bridges: [],
            hostsEntries: [
              create(HostsEntrySchema, { ip: '10.0.0.231', hostname: 'bridge-1' }),
              create(HostsEntrySchema, { ip: '10.0.0.232', hostname: 'bridge-2' }),
            ],
          }),
        },
      });
    })();
    const client = {
      openSession: vi.fn().mockReturnValue(stream),
      fetchBundle: vi.fn(),
    };

    const onTopologyUpdate = vi.fn();
    await runSession(
      client as unknown as Parameters<typeof runSession>[0],
      'https://test-bridge:443',
      makeConfig(),
      makeStubReporter(),
      { onRegistered: vi.fn(), onTopologyUpdate },
      new AbortController().signal,
      runtime,
    );

    expect(onTopologyUpdate).toHaveBeenCalledTimes(1);
    const [zctrlsArg, hostsArg] = onTopologyUpdate.mock.calls[0]!;
    expect(zctrlsArg).toEqual([]);
    expect(hostsArg).toEqual([
      { ip: '10.0.0.231', hostname: 'bridge-1' },
      { ip: '10.0.0.232', hostname: 'bridge-2' },
    ]);
  });

  it('forwards an empty hostsEntries list when zone controller omits the field', async () => {
    const stream = (async function* () {
      yield create(ServerMessageSchema, {
        kind: {
          case: 'sessionAccepted',
          value: create(SessionAcceptedSchema, {
            bridgeId: 'bridge-1',
            topology: [],
            agentVersion: AGENT_VERSION,
          }),
        },
      });
      yield create(ServerMessageSchema, {
        kind: {
          case: 'topologyUpdate',
          value: create(TopologyUpdateSchema, { bridges: [] }),
        },
      });
    })();
    const client = {
      openSession: vi.fn().mockReturnValue(stream),
      fetchBundle: vi.fn(),
    };

    const onTopologyUpdate = vi.fn();
    await runSession(
      client as unknown as Parameters<typeof runSession>[0],
      'https://test-bridge:443',
      makeConfig(),
      makeStubReporter(),
      { onRegistered: vi.fn(), onTopologyUpdate },
      new AbortController().signal,
      runtime,
    );

    expect(onTopologyUpdate).toHaveBeenCalledTimes(1);
    const [, hostsArg] = onTopologyUpdate.mock.calls[0]!;
    expect(hostsArg).toEqual([]);
  });
});

describe('runSession result outbox fallback', () => {
  beforeEach(() => {
    vi.mocked(mockDispatch).mockClear();
  });

  async function sendResultThroughSession(reporter: ResultReporter, outbox: SessionRuntime['outbox']) {
    let sendResult: Promise<void> | undefined;
    vi.mocked(mockDispatch).mockImplementation(async (req, send) => {
      sendResult = Promise.resolve(
        send({ type: 'work.response', work_id: req.work_id, status: 'success', output: {} }),
      );
      await sendResult.catch(() => undefined);
    });
    const work = create(WorkRequestSchema, { workId: 'w-outbox', operation: 'system.getArchitecture' });
    await runSession(
      makeClientYieldingWork(work) as unknown as Parameters<typeof runSession>[0],
      'https://test-bridge:443',
      makeConfig(),
      reporter,
      { onRegistered: vi.fn(), onTopologyUpdate: vi.fn() },
      new AbortController().signal,
      { ...runtime, ...(outbox === undefined ? {} : { outbox }) },
    );
    return sendResult!;
  }

  it('parks the terminal result in the outbox and settles the send when every zone controller failed', async () => {
    const reporter = makeStubReporter();
    vi.mocked(reporter.reportResult).mockRejectedValue(new Error('all 1 zone controllers failed'));
    const outbox = { enqueue: vi.fn().mockResolvedValue(undefined), flush: vi.fn(), list: vi.fn() };

    await expect(sendResultThroughSession(reporter, outbox)).resolves.toBeUndefined();
    expect(outbox.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'work.response', work_id: 'w-outbox', status: 'success' }),
    );
  });

  it('still rejects the send without an outbox (legacy behaviour)', async () => {
    const reporter = makeStubReporter();
    vi.mocked(reporter.reportResult).mockRejectedValue(new Error('all 1 zone controllers failed'));
    await expect(sendResultThroughSession(reporter, undefined)).rejects.toThrow('all 1 zone controllers failed');
  });

  it('a per-RPC deadline on a dead link parks the result after ONE attempt (real reporter, no retry storm)', async () => {
    const reportResult = vi.fn().mockRejectedValue(new ConnectError('deadline exceeded', Code.DeadlineExceeded));
    const pool = {
      listAddresses: () => ['https://test-bridge:443'],
      getClient: () => ({ reportResult }) as never,
      removeZctrl: () => {},
    };
    const reporter = createResultReporter(pool, { deadlineMs: 10_000 });
    const outbox = { enqueue: vi.fn().mockResolvedValue(undefined), flush: vi.fn(), list: vi.fn() };

    await expect(sendResultThroughSession(reporter, outbox)).resolves.toBeUndefined();
    expect(reportResult).toHaveBeenCalledTimes(1);
    expect(reportResult).toHaveBeenCalledWith(expect.anything(), { timeoutMs: 10_000 });
    expect(outbox.enqueue).toHaveBeenCalledWith(expect.objectContaining({ work_id: 'w-outbox', status: 'success' }));
  });
});

describe('runSession progress after a terminal result', () => {
  type Send = Parameters<typeof mockDispatch>[1];

  beforeEach(() => {
    vi.mocked(mockDispatch).mockClear();
    // Near-full jitter: a failed progress report sits ~200 ms in backoff before its retry.
    vi.spyOn(Math, 'random').mockReturnValue(0.99);
  });

  afterEach(() => {
    vi.mocked(Math.random).mockRestore();
  });

  async function openSessionWith(
    workIds: string[],
    reportResult: ReturnType<typeof vi.fn>,
    outbox?: SessionRuntime['outbox'],
  ) {
    let linkUp = false;
    const reportProgress = vi.fn(async (_progress: { workId: string }) => {
      if (!linkUp) throw new ConnectError('link down', Code.Unavailable);
    });
    const pool = {
      listAddresses: () => ['https://test-bridge:443'],
      getClient: () => ({ reportResult, reportProgress }) as never,
      removeZctrl: () => {},
    };
    const sends = new Map<string, Send>();
    vi.mocked(mockDispatch).mockImplementation(async (req, send) => {
      sends.set(req.work_id, send);
    });
    const works = workIds.map((workId) => create(WorkRequestSchema, { workId, operation: 'system.getArchitecture' }));
    await runSession(
      makeClientYieldingWorks(works) as unknown as Parameters<typeof runSession>[0],
      'https://test-bridge:443',
      makeConfig(),
      createResultReporter(pool),
      { onRegistered: vi.fn(), onTopologyUpdate: vi.fn() },
      new AbortController().signal,
      { ...runtime, ...(outbox === undefined ? {} : { outbox }) },
    );
    const attempts = (workId: string) => reportProgress.mock.calls.filter(([p]) => p.workId === workId).length;
    const progress = (workId: string) =>
      sends.get(workId)!({ type: 'work.progress', work_id: workId, progress: 0.5, message: 'trial in progress' });
    const result = (workId: string) =>
      sends.get(workId)!({ type: 'work.response', work_id: workId, status: 'success', output: {} });
    return { attempts, progress, result, restoreLink: () => (linkUp = true) };
  }

  it('drops progress in backoff once the result is accepted; another work item still delivers', async () => {
    const s = await openSessionWith(['w-1', 'w-2'], vi.fn().mockResolvedValue(undefined));
    void s.progress('w-1');
    void s.progress('w-2');
    await vi.waitFor(() => expect([s.attempts('w-1'), s.attempts('w-2')]).toEqual([1, 1]));

    s.restoreLink();
    await s.result('w-1');
    void s.progress('w-1');

    // w-2's retry shares w-1's backoff schedule, so once it lands w-1's would have too.
    await vi.waitFor(() => expect(s.attempts('w-2')).toBe(2));
    expect(s.attempts('w-1')).toBe(1);
  });

  it('a result parked in the outbox also abandons pending progress for that work item', async () => {
    const reportResult = vi.fn().mockRejectedValue(new ConnectError('bad token', Code.Unauthenticated));
    const outbox = { enqueue: vi.fn().mockResolvedValue(undefined), flush: vi.fn(), list: vi.fn() };
    const s = await openSessionWith(['w-1', 'w-2'], reportResult, outbox);
    void s.progress('w-1');
    void s.progress('w-2');
    await vi.waitFor(() => expect([s.attempts('w-1'), s.attempts('w-2')]).toEqual([1, 1]));

    await s.result('w-1');
    expect(outbox.enqueue).toHaveBeenCalledWith(expect.objectContaining({ work_id: 'w-1' }));
    s.restoreLink();

    await vi.waitFor(() => expect(s.attempts('w-2')).toBe(2));
    expect(s.attempts('w-1')).toBe(1);
  });

  it('settling the same work item twice is harmless and keeps its later progress dropped', async () => {
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const s = await openSessionWith(['w-1'], reportResult);
    s.restoreLink();

    await expect(s.result('w-1')).resolves.toBeUndefined();
    await expect(s.result('w-1')).resolves.toBeUndefined();
    await s.progress('w-1');

    expect(reportResult).toHaveBeenCalledTimes(2);
    expect(s.attempts('w-1')).toBe(0);
  });
});
