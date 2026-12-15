import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Code, ConnectError } from '@connectrpc/connect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CredentialHolder, TokenRenewer, type AgentConfig } from '@repo/agent-channel-client';

const h = vi.hoisted(() => {
  type Call = {
    addr: string;
    callbacks: { onRegistered: (b: unknown[]) => void; onTopologyUpdate: (b: unknown[], e: unknown[]) => void };
    signal: AbortSignal;
    runtime: unknown;
    resolve: (r: { permanent: boolean }) => void;
    reject: (e: unknown) => void;
  };
  const sessionCalls: Call[] = [];
  const runSession = vi.fn(
    (
      _client: unknown,
      addr: string,
      _config: unknown,
      _reporter: unknown,
      callbacks: Call['callbacks'],
      signal: AbortSignal,
      runtime: unknown,
    ) => {
      return new Promise<{ permanent: boolean }>((resolve, reject) => {
        sessionCalls.push({ addr, callbacks, signal, runtime, resolve, reject });
      });
    },
  );
  type RenewAck = { newExpiresInS: number; credential?: { token: string; expiresInS: number } };
  const renewToken = vi.fn(
    (_addr: string, _opts?: { signal?: AbortSignal }): Promise<RenewAck> => Promise.resolve({ newExpiresInS: 0 }),
  );
  const telemetryPool = {
    getClient: vi.fn((a: string) => ({ __addr: a })),
    removeZctrl: vi.fn(),
    listAddresses: vi.fn(() => []),
  };
  const pool = {
    getClient: vi.fn((a: string) => ({
      __addr: a,
      renewToken: (_req: unknown, opts?: { signal?: AbortSignal }) => renewToken(a, opts),
    })),
    removeZctrl: vi.fn(),
    listAddresses: vi.fn(() => []),
  };
  return {
    sessionCalls,
    runSession,
    renewToken,
    pool,
    createTransportPool: vi.fn((_config: unknown, _credentials: unknown) => pool),
    createSiblingTransportPool: vi.fn((_primary: unknown, _config: unknown, _credentials: unknown) => telemetryPool),
    telemetryPool,
    logShipper: { start: vi.fn(), stop: vi.fn() },
    tokenRenewer: { start: vi.fn(), stop: vi.fn() },
    sleepWithAbort: vi.fn().mockResolvedValue(undefined),
    onSessionAccepted: vi.fn<(liveClient: () => unknown) => void>(),
    onHostsEntries: vi.fn<(hostsEntries: ReadonlyArray<{ ip: string; hostname: string }>) => void>(),
  };
});

vi.mock('../session', () => ({ runSession: h.runSession }));
vi.mock('../result-reporter', () => ({ createResultReporter: () => ({}) }));
vi.mock('../log-shipper', () => ({
  LogShipper: vi.fn(function () {
    return h.logShipper;
  }),
}));
vi.mock('../trace-shipper', () => ({ createTraceSender: vi.fn(() => async () => {}) }));
// Pool, token renewal, and abortable sleep moved into the shared client package; partial-mock it.
vi.mock('@repo/agent-channel-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@repo/agent-channel-client')>()),
  createTransportPool: h.createTransportPool,
  createSiblingTransportPool: h.createSiblingTransportPool,
  TokenRenewer: vi.fn(function () {
    return h.tokenRenewer;
  }),
  sleepWithAbort: h.sleepWithAbort,
}));

import { createOperationRegistry } from '../../dispatch/registry';
import { BootstrapExchangeError } from '../agent-credential';
import { GrpcConnectionManager, type GrpcConnectionManagerOptions } from '../grpc-manager';
import { LogShipper } from '../log-shipper';
import { createTraceSender } from '../trace-shipper';

function makeConfig(addresses: string[], auth: AgentConfig['auth'] = { token: 't' }): AgentConfig {
  return {
    device_id: 'dev-1',
    zone_id: '00000000-0000-4000-8000-000000000001',
    insecure: false,
    bridges: addresses.map((address) => ({ address })),
    auth,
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

const registry = createOperationRegistry({});

const options: GrpcConnectionManagerOptions = {
  agentVersion: '1.2.3-test',
  registry,
  onSessionAccepted: h.onSessionAccepted,
  onHostsEntries: h.onHostsEntries,
};

function acceptedProvider(): () => unknown {
  h.sessionCalls[0]!.callbacks.onRegistered([]);
  const provider = h.onSessionAccepted.mock.calls[0]?.[0];
  if (provider === undefined) throw new Error('onSessionAccepted was not called');
  return provider;
}

describe('GrpcConnectionManager lifecycle', () => {
  let mgr: GrpcConnectionManager | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    h.sessionCalls.length = 0;
  });

  afterEach(() => {
    mgr?.stop();
    mgr = null;
  });

  it('reconcile starts one session per configured zone controller', async () => {
    mgr = new GrpcConnectionManager(makeConfig(['b1:443', 'b2:443']), options);
    await mgr.start();

    await vi.waitFor(() => expect(h.runSession).toHaveBeenCalledTimes(2));
    expect(h.pool.getClient).toHaveBeenCalledTimes(2);
    expect(h.logShipper.start).toHaveBeenCalledOnce();
    expect(h.tokenRenewer.start).toHaveBeenCalledOnce();
  });

  it('a permanent result evicts the zone controller and a later reconcile does not re-add it', async () => {
    mgr = new GrpcConnectionManager(makeConfig(['b1:443']), options);
    await mgr.start();
    await vi.waitFor(() => expect(h.sessionCalls).toHaveLength(1));

    const first = h.sessionCalls[0]!;
    first.resolve({ permanent: true });

    await vi.waitFor(() => expect(h.pool.removeZctrl).toHaveBeenCalledWith(first.addr));
    await vi.waitFor(() => expect(h.telemetryPool.removeZctrl).toHaveBeenCalledWith(first.addr));

    first.callbacks.onTopologyUpdate([{ address: 'b1:443', bridge_id: 'x' }], []);
    await Promise.resolve();
    expect(h.runSession).toHaveBeenCalledTimes(1);
  });

  it('a non-permanent result reconnects after a backoff sleep', async () => {
    mgr = new GrpcConnectionManager(makeConfig(['b1:443']), options);
    await mgr.start();
    await vi.waitFor(() => expect(h.sessionCalls).toHaveLength(1));

    h.sessionCalls[0]!.resolve({ permanent: false });

    await vi.waitFor(() => expect(h.sessionCalls).toHaveLength(2));
    expect(h.sleepWithAbort).toHaveBeenCalled();
    expect(h.sessionCalls[1]!.addr).toBe(h.sessionCalls[0]!.addr);
    expect(h.sleepWithAbort.mock.calls[0]![0]).toBeGreaterThanOrEqual(1_000);
  });

  it('reconcile is idempotent — re-listing an active zone controller does not start a second session', async () => {
    mgr = new GrpcConnectionManager(makeConfig(['b1:443']), options);
    await mgr.start();
    await vi.waitFor(() => expect(h.sessionCalls).toHaveLength(1));

    h.sessionCalls[0]!.callbacks.onTopologyUpdate([{ address: 'b1:443', bridge_id: 'x' }], []);
    await Promise.resolve();
    expect(h.runSession).toHaveBeenCalledTimes(1);
  });

  it('reconcile removes a dropped zone controller: aborts its session and calls pool.removeZctrl', async () => {
    mgr = new GrpcConnectionManager(makeConfig(['b1:443', 'b2:443']), options);
    await mgr.start();
    await vi.waitFor(() => expect(h.sessionCalls).toHaveLength(2));

    const b2 = h.sessionCalls.find((c) => c.addr.includes('b2'))!;
    h.sessionCalls[0]!.callbacks.onTopologyUpdate([{ address: 'b1:443', bridge_id: 'x' }], []);
    await Promise.resolve();

    expect(b2.signal.aborted).toBe(true);
    expect(h.pool.removeZctrl).toHaveBeenCalledWith(b2.addr);
    expect(h.telemetryPool.removeZctrl).toHaveBeenCalledWith(b2.addr);
  });

  it('ships logs on the telemetry pool, not the pool carrying the sessions', async () => {
    mgr = new GrpcConnectionManager(makeConfig(['b1:443']), options);
    await mgr.start();
    await vi.waitFor(() => expect(h.sessionCalls).toHaveLength(1));

    const ctorArg = vi.mocked(LogShipper).mock.calls[0]?.[0] as { pool: unknown } | undefined;
    expect(ctorArg?.pool).toBe(h.telemetryPool);
    expect(ctorArg?.pool).not.toBe(h.pool);
  });

  it('ships traces on the telemetry pool, not the pool carrying the sessions', async () => {
    mgr = new GrpcConnectionManager(makeConfig(['b1:443']), options);
    await mgr.start();
    await vi.waitFor(() => expect(h.sessionCalls).toHaveLength(1));

    const ctorArg = vi.mocked(createTraceSender).mock.calls[0]?.[0] as { pool: unknown } | undefined;
    expect(ctorArg?.pool).toBe(h.telemetryPool);
    expect(ctorArg?.pool).not.toBe(h.pool);
  });

  it('stop() aborts all sessions and stops the log shipper and token renewer', async () => {
    mgr = new GrpcConnectionManager(makeConfig(['b1:443', 'b2:443']), options);
    await mgr.start();
    await vi.waitFor(() => expect(h.sessionCalls).toHaveLength(2));
    const signals = h.sessionCalls.map((c) => c.signal);

    mgr.stop();
    mgr = null;

    expect(signals.every((s) => s.aborted)).toBe(true);
    expect(h.logShipper.stop).toHaveBeenCalledOnce();
    expect(h.tokenRenewer.stop).toHaveBeenCalledOnce();
  });

  it('stop() clears the keep-alive interval timer', async () => {
    const clearSpy = vi.spyOn(globalThis, 'clearInterval');
    mgr = new GrpcConnectionManager(makeConfig(['b1:443']), options);
    await mgr.start();
    await vi.waitFor(() => expect(h.sessionCalls).toHaveLength(1));

    mgr.stop();
    mgr = null;

    expect(clearSpy).toHaveBeenCalled();
    clearSpy.mockRestore();
  });

  it('a thrown session iteration backs off at max and retries the same address (no leak)', async () => {
    mgr = new GrpcConnectionManager(makeConfig(['b1:443']), options);
    await mgr.start();
    await vi.waitFor(() => expect(h.sessionCalls).toHaveLength(1));

    const first = h.sessionCalls[0]!;
    first.reject(new Error('boom'));

    await vi.waitFor(() => expect(h.sessionCalls).toHaveLength(2));
    expect(h.sleepWithAbort).toHaveBeenCalledWith(60_000, expect.anything());
    expect(h.sessionCalls[1]!.addr).toBe(first.addr);
    expect(h.pool.removeZctrl).not.toHaveBeenCalled();
    expect(h.runSession.mock.calls.every((c) => c[1] === first.addr)).toBe(true);
  });

  it('a crashed session loop aborts the session and deletes its entry (no leak)', async () => {
    h.sleepWithAbort.mockRejectedValueOnce(new Error('sleep crashed'));
    mgr = new GrpcConnectionManager(makeConfig(['b1:443']), options);
    await mgr.start();
    await vi.waitFor(() => expect(h.sessionCalls).toHaveLength(1));

    const first = h.sessionCalls[0]!;
    first.reject(new Error('boom'));

    await vi.waitFor(() => expect(first.signal.aborted).toBe(true));
    first.callbacks.onTopologyUpdate([{ address: 'b1:443', bridge_id: 'x' }], []);
    await vi.waitFor(() => expect(h.sessionCalls).toHaveLength(2));
  });

  it('a sustained session resets backoff so the next reconnect delay drops to the floor', async () => {
    vi.useFakeTimers();
    const rnd = vi.spyOn(Math, 'random').mockReturnValue(0.999);
    try {
      mgr = new GrpcConnectionManager(makeConfig(['b1:443']), options);
      await mgr.start();
      await vi.waitFor(() => expect(h.sessionCalls).toHaveLength(1));

      h.sessionCalls[0]!.resolve({ permanent: false });
      await vi.waitFor(() => expect(h.sessionCalls).toHaveLength(2));
      h.sessionCalls[1]!.resolve({ permanent: false });
      await vi.waitFor(() => expect(h.sessionCalls).toHaveLength(3));
      const escalatedDelay = h.sleepWithAbort.mock.calls[1]![0] as number;
      expect(escalatedDelay).toBeGreaterThan(1_000);

      h.sessionCalls[2]!.callbacks.onRegistered([]);
      vi.setSystemTime(Date.now() + 30_000);
      h.sessionCalls[2]!.resolve({ permanent: false });
      await vi.waitFor(() => expect(h.sessionCalls).toHaveLength(4));

      const postResetDelay = h.sleepWithAbort.mock.calls[2]![0] as number;
      expect(postResetDelay).toBe(1_000);
      expect(postResetDelay).toBeLessThan(escalatedDelay);
    } finally {
      rnd.mockRestore();
      vi.useRealTimers();
    }
  });

  it('an accept-then-drop session under one heartbeat interval does not reset backoff', async () => {
    vi.useFakeTimers();
    const rnd = vi.spyOn(Math, 'random').mockReturnValue(0.999);
    try {
      mgr = new GrpcConnectionManager(makeConfig(['b1:443']), options);
      await mgr.start();
      await vi.waitFor(() => expect(h.sessionCalls).toHaveLength(1));

      h.sessionCalls[0]!.resolve({ permanent: false });
      await vi.waitFor(() => expect(h.sessionCalls).toHaveLength(2));
      h.sessionCalls[1]!.resolve({ permanent: false });
      await vi.waitFor(() => expect(h.sessionCalls).toHaveLength(3));
      const escalatedDelay = h.sleepWithAbort.mock.calls[1]![0] as number;
      expect(escalatedDelay).toBeGreaterThan(1_000);

      h.sessionCalls[2]!.callbacks.onRegistered([]);
      vi.setSystemTime(Date.now() + 5_000);
      h.sessionCalls[2]!.resolve({ permanent: false });
      await vi.waitFor(() => expect(h.sessionCalls).toHaveLength(4));

      const nextDelay = h.sleepWithAbort.mock.calls[2]![0] as number;
      expect(nextDelay).toBeGreaterThan(escalatedDelay);
      expect(nextDelay).not.toBe(1_000);
    } finally {
      rnd.mockRestore();
      vi.useRealTimers();
    }
  });

  function addrOf(client: unknown): string {
    if (client !== null && typeof client === 'object' && '__addr' in client && typeof client.__addr === 'string') {
      return client.__addr;
    }
    throw new Error('expected stub client with __addr');
  }

  it('passes the agent version and registry to every session', async () => {
    mgr = new GrpcConnectionManager(makeConfig(['b1:443']), options);
    await mgr.start();
    await vi.waitFor(() => expect(h.sessionCalls).toHaveLength(1));

    expect(h.sessionCalls[0]!.runtime).toEqual({ agentVersion: '1.2.3-test', registry });
  });

  it('calls onSessionAccepted each time a session registers, even with an empty topology', async () => {
    mgr = new GrpcConnectionManager(makeConfig(['b1:443']), options);
    await mgr.start();
    await vi.waitFor(() => expect(h.sessionCalls).toHaveLength(1));

    h.sessionCalls[0]!.callbacks.onRegistered([]);
    h.sessionCalls[0]!.callbacks.onRegistered([]);

    expect(h.onSessionAccepted).toHaveBeenCalledTimes(2);
  });

  it('hands topology hosts entries to onHostsEntries', async () => {
    mgr = new GrpcConnectionManager(makeConfig(['b1:443']), options);
    await mgr.start();
    await vi.waitFor(() => expect(h.sessionCalls).toHaveLength(1));

    const entries = [{ ip: '10.0.0.5', hostname: 'bridge-a' }];
    h.sessionCalls[0]!.callbacks.onTopologyUpdate([], entries);

    expect(h.onHostsEntries).toHaveBeenCalledWith(entries);
  });

  it('runs without the optional hooks', async () => {
    mgr = new GrpcConnectionManager(makeConfig(['b1:443']), { agentVersion: '1.2.3-test', registry });
    await mgr.start();
    await vi.waitFor(() => expect(h.sessionCalls).toHaveLength(1));

    expect(() => {
      h.sessionCalls[0]!.callbacks.onRegistered([]);
      h.sessionCalls[0]!.callbacks.onTopologyUpdate([], [{ ip: '10.0.0.5', hostname: 'bridge-a' }]);
    }).not.toThrow();
  });

  it('flushes the outbox on session accept and propagates it into the session runtime', async () => {
    const outbox = { flush: vi.fn().mockResolvedValue(0), enqueue: vi.fn(), list: vi.fn() };
    mgr = new GrpcConnectionManager(makeConfig(['b1:443']), { ...options, outbox });
    await mgr.start();
    await vi.waitFor(() => expect(h.sessionCalls).toHaveLength(1));

    h.sessionCalls[0]!.callbacks.onRegistered([]);
    await vi.waitFor(() => expect(outbox.flush).toHaveBeenCalledTimes(1));
    expect(outbox.flush).toHaveBeenCalledWith(expect.any(Function));
    expect(h.sessionCalls[0]!.runtime).toEqual(expect.objectContaining({ outbox }));
  });

  it('a manager without an outbox never attempts a flush', async () => {
    const withoutOutbox = { ...options };
    mgr = new GrpcConnectionManager(makeConfig(['b1:443']), withoutOutbox);
    await mgr.start();
    await vi.waitFor(() => expect(h.sessionCalls).toHaveLength(1));

    expect(() => h.sessionCalls[0]!.callbacks.onRegistered([])).not.toThrow();
    expect(h.sessionCalls[0]!.runtime).toEqual(expect.not.objectContaining({ outbox: expect.anything() }));
  });

  it('live-client provider rotates across live zone controllers instead of pinning to index 0', async () => {
    mgr = new GrpcConnectionManager(makeConfig(['b1:443', 'b2:443', 'b3:443']), options);
    await mgr.start();
    await vi.waitFor(() => expect(h.sessionCalls).toHaveLength(3));

    const provider = acceptedProvider();
    const picks = [provider(), provider(), provider()].map(addrOf);

    expect(new Set(picks).size).toBeGreaterThan(1);
    expect(picks).toEqual([...new Set(picks)]);
  });

  it('live-client provider never returns a permanently-rejected / removed zone controller', async () => {
    mgr = new GrpcConnectionManager(makeConfig(['b1:443', 'b2:443', 'b3:443']), options);
    await mgr.start();
    await vi.waitFor(() => expect(h.sessionCalls).toHaveLength(3));

    const provider = acceptedProvider();
    const evicted = h.sessionCalls.find((c) => c.addr.includes('b2'))!;
    evicted.resolve({ permanent: true });
    await vi.waitFor(() => expect(h.pool.removeZctrl).toHaveBeenCalledWith(evicted.addr));
    await vi.waitFor(() => expect(h.telemetryPool.removeZctrl).toHaveBeenCalledWith(evicted.addr));

    const picks = Array.from({ length: 6 }, () => provider()).map(addrOf);
    expect(picks).not.toContain(evicted.addr);
    expect(new Set(picks)).toEqual(new Set([h.sessionCalls[0]!.addr, h.sessionCalls[2]!.addr]));
  });

  it('live-client provider returns null when no zone controller is live', async () => {
    mgr = new GrpcConnectionManager(makeConfig(['b1:443']), options);
    await mgr.start();
    await vi.waitFor(() => expect(h.sessionCalls).toHaveLength(1));

    const provider = acceptedProvider();
    h.sessionCalls[0]!.resolve({ permanent: true });
    await vi.waitFor(() => expect(h.pool.removeZctrl).toHaveBeenCalled());

    expect(provider()).toBeNull();
  });
});

function sharedHolder(): CredentialHolder {
  const holder = h.createTransportPool.mock.calls[0]?.[1];
  if (!(holder instanceof CredentialHolder)) throw new Error('pool was not built with a CredentialHolder');
  return holder;
}

describe('GrpcConnectionManager credential bootstrap', () => {
  let mgr: GrpcConnectionManager | null = null;
  let dir: string;
  let bootstrapPath: string;
  let credentialPath: string;

  function bootstrapConfig(addresses: string[]): AgentConfig {
    return makeConfig(addresses, { bootstrap_token_file: bootstrapPath, credential_path: credentialPath });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    h.renewToken.mockReset();
    h.renewToken.mockImplementation(async () => ({ newExpiresInS: 0 }));
    h.sessionCalls.length = 0;
    dir = mkdtempSync(join(tmpdir(), 'agent-bootstrap-'));
    bootstrapPath = join(dir, 'bootstrap-token');
    credentialPath = join(dir, 'run', 'agent-credential');
    writeFileSync(bootstrapPath, 'boot-token\n');
  });

  afterEach(() => {
    mgr?.stop();
    mgr = null;
    rmSync(dir, { recursive: true, force: true });
  });

  it('exchanges the bootstrap token before opening any session', async () => {
    let release: () => void = () => {};
    const tokensSeen: string[] = [];
    h.renewToken.mockImplementation(async () => {
      tokensSeen.push(sharedHolder().current());
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { newExpiresInS: 86_400, credential: { token: 'device-token', expiresInS: 86_400 } };
    });
    mgr = new GrpcConnectionManager(bootstrapConfig(['b1:443', 'b2:443']), options);

    const started = mgr.start();
    await vi.waitFor(() => expect(h.renewToken).toHaveBeenCalledOnce());
    expect(h.runSession).not.toHaveBeenCalled();
    expect(h.tokenRenewer.start).not.toHaveBeenCalled();
    release();
    await started;

    expect(tokensSeen).toEqual(['boot-token']);
    expect(sharedHolder().current()).toBe('device-token');
    await vi.waitFor(() => expect(h.runSession).toHaveBeenCalledTimes(2));
    expect(h.tokenRenewer.start).toHaveBeenCalledOnce();
  });

  it('persists the exchanged credential with mode 0600 and deletes the bootstrap file', async () => {
    h.renewToken.mockResolvedValue({ newExpiresInS: 3600, credential: { token: 'device-token', expiresInS: 3600 } });
    mgr = new GrpcConnectionManager(bootstrapConfig(['b1:443']), options);

    await mgr.start();

    expect(JSON.parse(readFileSync(credentialPath, 'utf8'))).toEqual({ token: 'device-token', expires_in_s: 3600 });
    expect(statSync(credentialPath).mode & 0o777).toBe(0o600);
    expect(existsSync(bootstrapPath)).toBe(false);
  });

  it('shares one credential holder between the session and telemetry pools and the token renewer', async () => {
    h.renewToken.mockResolvedValue({ newExpiresInS: 3600, credential: { token: 'device-token', expiresInS: 3600 } });
    mgr = new GrpcConnectionManager(bootstrapConfig(['b1:443']), options);

    await mgr.start();

    const holder = sharedHolder();
    expect(h.createSiblingTransportPool.mock.calls[0]?.[2]).toBe(holder);
    expect(vi.mocked(TokenRenewer).mock.calls[0]?.[0]).toMatchObject({ credentials: holder });
  });

  it('exits fatally when a zone controller rejects the bootstrap token as unauthenticated', async () => {
    h.renewToken.mockRejectedValue(new ConnectError('bootstrap token already used', Code.Unauthenticated));
    mgr = new GrpcConnectionManager(bootstrapConfig(['b1:443', 'b2:443']), options);

    await expect(mgr.start()).rejects.toBeInstanceOf(BootstrapExchangeError);

    expect(h.renewToken).toHaveBeenCalledOnce();
    expect(h.runSession).not.toHaveBeenCalled();
    expect(h.logShipper.start).not.toHaveBeenCalled();
    expect(h.tokenRenewer.start).not.toHaveBeenCalled();
    expect(existsSync(credentialPath)).toBe(false);
  });

  it('exits fatally when the exchange returns no credential', async () => {
    h.renewToken.mockResolvedValue({ newExpiresInS: 86_400 });
    mgr = new GrpcConnectionManager(bootstrapConfig(['b1:443']), options);

    await expect(mgr.start()).rejects.toThrow(/returned no credential/);

    expect(h.runSession).not.toHaveBeenCalled();
    expect(existsSync(credentialPath)).toBe(false);
  });

  it('exits fatally when the bootstrap token file is missing', async () => {
    rmSync(bootstrapPath);
    mgr = new GrpcConnectionManager(bootstrapConfig(['b1:443']), options);

    await expect(mgr.start()).rejects.toThrow(/bootstrap token file not found/);

    expect(h.renewToken).not.toHaveBeenCalled();
    expect(h.runSession).not.toHaveBeenCalled();
  });

  it('tries the next zone controller when one is unreachable', async () => {
    h.renewToken.mockImplementation(async (addr: string) => {
      if (addr.includes('b1')) throw new ConnectError('connect ECONNREFUSED', Code.Unavailable);
      return { newExpiresInS: 3600, credential: { token: 'device-token', expiresInS: 3600 } };
    });
    mgr = new GrpcConnectionManager(bootstrapConfig(['b1:443', 'b2:443']), options);

    await mgr.start();

    expect(h.renewToken.mock.calls.map(([addr]) => addr)).toEqual(['https://b1:443', 'https://b2:443']);
    expect(h.sleepWithAbort).not.toHaveBeenCalled();
    expect(sharedHolder().current()).toBe('device-token');
  });

  it('backs off and retries when every zone controller fails transiently', async () => {
    h.renewToken
      .mockRejectedValueOnce(new ConnectError('down', Code.Unavailable))
      .mockRejectedValueOnce(new ConnectError('busy', Code.Internal))
      .mockResolvedValue({ newExpiresInS: 3600, credential: { token: 'device-token', expiresInS: 3600 } });
    mgr = new GrpcConnectionManager(bootstrapConfig(['b1:443', 'b2:443']), options);

    await mgr.start();

    expect(h.renewToken).toHaveBeenCalledTimes(3);
    expect(h.sleepWithAbort).toHaveBeenCalledOnce();
    expect(h.sleepWithAbort.mock.calls[0]?.[0]).toBeGreaterThanOrEqual(1_000);
    await vi.waitFor(() => expect(h.runSession).toHaveBeenCalledTimes(2));
  });

  it('reuses a persisted credential on restart and skips the exchange', async () => {
    mgr = new GrpcConnectionManager(bootstrapConfig(['b1:443']), options);
    h.renewToken.mockResolvedValue({ newExpiresInS: 3600, credential: { token: 'device-token', expiresInS: 3600 } });
    await mgr.start();
    mgr.stop();
    vi.clearAllMocks();
    writeFileSync(bootstrapPath, 'unused-boot-token');

    mgr = new GrpcConnectionManager(bootstrapConfig(['b1:443']), options);
    await mgr.start();

    expect(h.renewToken).not.toHaveBeenCalled();
    expect(sharedHolder().current()).toBe('device-token');
    expect(existsSync(bootstrapPath)).toBe(true);
    await vi.waitFor(() => expect(h.runSession).toHaveBeenCalledOnce());
  });

  it('falls back to the bootstrap exchange when the persisted credential is corrupt', async () => {
    credentialPath = join(dir, 'corrupt-credential');
    writeFileSync(credentialPath, '{"token": 42}');
    h.renewToken.mockResolvedValue({ newExpiresInS: 3600, credential: { token: 'device-token', expiresInS: 3600 } });
    mgr = new GrpcConnectionManager(bootstrapConfig(['b1:443']), options);

    await mgr.start();

    expect(h.renewToken).toHaveBeenCalledOnce();
    expect(JSON.parse(readFileSync(credentialPath, 'utf8'))).toEqual({ token: 'device-token', expires_in_s: 3600 });
  });

  it('stop() during the exchange aborts it without opening sessions', async () => {
    h.renewToken.mockImplementation(
      (_addr: string, opts?: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => reject(new ConnectError('aborted', Code.Canceled)));
        }),
    );
    mgr = new GrpcConnectionManager(bootstrapConfig(['b1:443']), options);

    const started = mgr.start();
    await vi.waitFor(() => expect(h.renewToken).toHaveBeenCalledOnce());
    mgr.stop();

    await expect(started).resolves.toBeUndefined();
    expect(h.runSession).not.toHaveBeenCalled();
    expect(existsSync(bootstrapPath)).toBe(true);
  });

  it('uses the configured token without any exchange in legacy mode', async () => {
    mgr = new GrpcConnectionManager(makeConfig(['b1:443']), options);

    await mgr.start();

    expect(h.renewToken).not.toHaveBeenCalled();
    expect(sharedHolder().current()).toBe('t');
  });
});
