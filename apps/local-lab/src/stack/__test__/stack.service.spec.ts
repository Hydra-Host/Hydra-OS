import { ConflictException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { of, Subject, type Observable } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { APPLY_SATISFIES, type FleetPlanes } from '@repo/local-lab-contract';

import type { FleetProgress } from '../../common/pc-schemas';
import { type RunSection } from '../../contract';
import { ADDABLE_NODE_KINDS } from '../../fleet/fleet-topology.service';
import { NULL_OP_LEASE_GATE, type OpLeaseGate } from '../../runner/op-lease-gate';
import { NULL_RUN_SINK } from '../../runner/run-sink';
import { RunnerService, type RunInfo, type RunState } from '../../runner/runner.service';
import { pendingClasses, readSnapshot, writeSnapshot } from '../../services/applied-snapshot';
import { useScratchState } from '../../services/__test__/isolated-state';
import { ScenarioLeaseService } from '../../scenario/run/scenario-lease.service';
import { swapDiffSet } from '../../services/mode-drift';
import { procIsDepReady } from '../../services/process-compose.client';
import { RedeployService } from '../../services/redeploy.service';
import type { RestartOpts } from '../../services/stack-restart.service';
import { FleetNetworkApplyService } from '../fleet-network-apply.service';
import { StackService } from '../stack.service';

vi.mock('../../services/mode-drift', () => ({ swapDiffSet: vi.fn() }));

const VM_ONLY: FleetPlanes = { vm: true, baremetal: false };
const BM_ONLY: FleetPlanes = { vm: false, baremetal: true };
const BOTH: FleetPlanes = { vm: true, baremetal: true };

const progress = (o: Partial<FleetProgress> = {}): FleetProgress => ({
  phase: 'up',
  step: 'ready',
  label: 'ready',
  node: null,
  index: 0,
  total: 0,
  stepOrdinal: 8,
  stepCount: 9,
  startedAt: 1,
  updatedAt: 2,
  error: null,
  ...o,
});

function waitForFinalization(runner: Pick<RunnerService, 'finalize'>) {
  return vi.waitFor(() => expect(runner.finalize).toHaveBeenCalled(), vi.isFakeTimers() ? {} : { interval: 1 });
}

function makeService(opts: { realRedeploy?: boolean; gate?: OpLeaseGate } = {}) {
  const createdRuns: RunState[] = [];
  const runner = {
    list: vi.fn((): RunInfo[] => []),
    create: vi.fn((opts: { section: RunSection; opId: string; label: string }): RunState => {
      const run: RunState = {
        runId: `created-${opts.label}`,
        section: opts.section,
        opId: opts.opId,
        label: opts.label,
        status: 'running',
        startedAt: 1,
        exitCode: null,
        log$: new Subject<string>(),
        lines: [],
        bytes: 0,
      };
      createdRuns.push(run);
      return run;
    }),
    emit: vi.fn(),
    spawn: vi.fn(
      (
        _run: RunState,
        _cmd: string,
        _args: string[],
        _extraEnv: Record<string, string> = {},
        _opts: { cwd?: string } = {},
      ) => Promise.resolve(0),
    ),
    spawnPty: vi.fn((_run: RunState, _cmd: string, _args: string[], _extraEnv: Record<string, string> = {}) =>
      Promise.resolve(0),
    ),
    finalize: vi.fn(),
    cancel: vi.fn(() => true),
    getRun: vi.fn(),
    expectRestart: vi.fn((_run: RunState) => undefined),
  };
  const pc = {
    start: vi.fn((_name: string) => Promise.resolve()),
    stop: vi.fn(() => Promise.resolve()),
    restart: vi.fn((_name: string) => Promise.resolve()),
    restartAndWait: vi.fn((_name: string): Promise<boolean> => Promise.resolve(true)),
    waitUntilDepReady: vi.fn((_name: string): Promise<boolean> => Promise.resolve(true)),
    tailError: vi.fn((_name: string): string | undefined => undefined),
    taskLogFile: vi.fn((name: string): string => `/logs/${name}.log`),
    taskLogDir: vi.fn((): string => join(tmpdir(), 'lab-no-task-logs')),
    socketMtimeMs: vi.fn((): number | null => null),
    tailFileLast: vi.fn((_path: string): string | undefined => undefined),
    processInfo: vi.fn(
      (): Promise<{ environment: string[] }> => Promise.resolve({ environment: ['HYDRAOS_HUB_PRIVATE_KEY=zone-key'] }),
    ),
    ensureRunning: vi.fn(() => Promise.resolve()),
    ensureStopped: vi.fn(() => Promise.resolve()),
    stopAndWait: vi.fn((_name: string): Promise<boolean> => Promise.resolve(true)),
    listAll: vi.fn(
      (): Promise<{ name: string; status: string; is_ready?: string; exit_code?: number }[]> => Promise.resolve([]),
    ),
    list: vi.fn(
      (): Promise<{ name: string; status: string }[]> => Promise.resolve([{ name: 'spoke', status: 'Running' }]),
    ),
    logFile: vi.fn((): string => '/dev/null'),
    followFile: vi.fn((): Observable<string> => of()),
  };
  const catalogMap = new Map<string, { namespace: string; label: string; port: number | null; disabled: boolean }>([
    ['postgres', { namespace: 'datastore', label: 'Postgres', port: null, disabled: false }],
    ['redis', { namespace: 'datastore', label: 'Redis', port: null, disabled: false }],
    ['nginx', { namespace: 'datastore', label: 'Nginx', port: null, disabled: false }],
    ['thanos', { namespace: 'datastore', label: 'Thanos', port: null, disabled: false }],
    ['virtqemud', { namespace: 'fleet', label: 'libvirt daemon', port: null, disabled: false }],
    ['spoke', { namespace: 'spoke', label: 'Bridge', port: 8000, disabled: false }],
  ]);
  const redeploy = {
    stopAll: vi.fn(),
    control: vi.fn(
      (_id: string, _a: string): Promise<{ ok: boolean; detail?: string }> => Promise.resolve({ ok: true }),
    ),
    restartInOrder: vi.fn(
      (_run: RunState, _label: string, _names: string[]): Promise<boolean> => Promise.resolve(true),
    ),
  };
  vi.mocked(swapDiffSet).mockReset().mockResolvedValue(['spoke', 'hub-api', 'fleet']);
  const overlay = {
    labBridges: vi.fn((): { proc: string }[] => [{ proc: 'spoke' }]),
    planes: vi.fn((): FleetPlanes => BM_ONLY),
    bmUplink: vi.fn((): { iface: string; ip: string } | null => ({ iface: 'eth0', ip: '10.0.0.5' })),
    recordApplied: vi.fn(),
    registerTelemetryApplyHook: vi.fn(),
    overlayEntries: vi.fn((): Record<string, string> => ({ 'stackDefaults.spoke.LOG_LEVEL': 'info' })),
    pendingClasses: vi.fn((): string[] => []),
  };
  const rendered = {
    dependsGraph: vi.fn(() => Promise.resolve({})),
    catalog: vi.fn(() => Promise.resolve(catalogMap)),
    catalogOrEmpty: vi.fn(() => Promise.resolve(catalogMap)),
    refreshFleetYaml: vi.fn((): Promise<string | null> => Promise.resolve(null)),
    applyOverlay: vi.fn((): Promise<string | null> => Promise.resolve('/repo/config.yaml')),
    buildRenderedConfig: vi.fn((): Promise<string> => Promise.resolve('/repo/config.yaml')),
  };
  const fleetStatus = { status: vi.fn(), readProgress: vi.fn((): FleetProgress | null => null) };
  const fleet = {
    pending: vi.fn(() =>
      Promise.resolve({
        inSync: true,
        severity: 'in-sync',
        desiredDigest: '',
        appliedDigest: null,
        appliedAt: null,
        summary: { added: 0, removed: 0, changed: 0, unchanged: 0 },
        nodes: { added: [], removed: [], changed: [] },
        network: { changed: false, fields: [] },
        note: null,
      }),
    ),
    invalidatePending: vi.fn(),
    planesChangePending: vi.fn((): boolean => true),
    addSeededNodesConfig: vi.fn(
      (
        _seed: 'commissioning' | 'none',
        _count: number,
      ): Promise<{ added: string[]; existing: number; renamed: { from: string; to: string }[] }> =>
        Promise.resolve({ added: [], existing: 2, renamed: [] }),
    ),
    isIpxeBakedFor: vi.fn((_chainBase: string): boolean => false),
    runningSpokeBakeMismatch: vi.fn((): Promise<{ running: string; baked: string } | null> => Promise.resolve(null)),
  };
  const fleetReset = {
    countActiveSagaJobs: vi.fn((): Promise<number> => Promise.resolve(0)),
  };
  const repoBranch = {
    repoPath: vi.fn((): string | undefined => '/repo'),
  };
  const sudo = {
    preflight: vi.fn((): Promise<{ ok: boolean; reason?: string }> => Promise.resolve({ ok: true })),
  };
  const stackRestart = {
    restartStackDetached: vi.fn((_run: RunState, _opts: RestartOpts) => Promise.resolve()),
  };
  const uplinkPrefix = {
    configure: vi.fn((_run: RunState, _emit: (text: string) => void): Promise<number> => Promise.resolve(0)),
  };
  const svc = new StackService(
    runner as unknown as RunnerService,
    opts.realRedeploy
      ? new RedeployService(
          pc as never,
          rendered as never,
          overlay as never,
          runner as never,
          stackRestart as never,
          opts.gate ?? NULL_OP_LEASE_GATE,
        )
      : (redeploy as never),
    overlay as never,
    rendered as never,
    pc as never,
    fleetStatus as never,
    fleet as never,
    fleetReset as never,
    repoBranch as never,
    sudo as never,
    stackRestart as never,
    uplinkPrefix as never,
    new FleetNetworkApplyService(runner as never, pc as never, rendered as never, overlay as never),
    opts.gate ?? NULL_OP_LEASE_GATE,
  );
  stubPlan(svc, null);
  return {
    svc,
    runner,
    pc,
    redeploy,
    overlay,
    rendered,
    fleet,
    fleetReset,
    repoBranch,
    sudo,
    stackRestart,
    uplinkPrefix,
    fleetStatus,
    createdRuns,
    swapDiffSet: vi.mocked(swapDiffSet),
  };
}

function stubPlan(svc: StackService, plan: unknown) {
  const { fleetNet } = svc as unknown as { fleetNet: { captureApplyPlan: () => Promise<unknown> } };
  return vi.spyOn(fleetNet, 'captureApplyPlan').mockResolvedValue(plan);
}

function commitAfterAnchor(fleet: { planesChangePending: ReturnType<typeof vi.fn> }): void {
  let calls = 0;
  fleet.planesChangePending.mockImplementation(() => calls++ === 0);
}
const READY_ALL = [
  { name: 'spoke', status: 'Running', is_ready: 'Ready' },
  { name: 'hub-api', status: 'Running', is_ready: 'Ready' },
  { name: 'fleet', status: 'Running', is_ready: 'Ready' },
];

describe('StackService single-flight guard', () => {
  it('rejects a second stack lifecycle op while one is in flight in the same lane', () => {
    const { svc } = makeService();
    svc.start('reconcile');
    expect(() => svc.start('restart')).toThrow(ConflictException);
  });

  it('allows a read-only op (group status) even while a lifecycle op is in flight', () => {
    const { svc } = makeService();
    svc.start('reconcile');
    expect(() => svc.start('db-drift')).not.toThrow();
  });

  it('does not let an in-flight read-only op block a lifecycle op', () => {
    const { svc } = makeService();
    svc.start('db-drift');
    expect(() => svc.start('reconcile')).not.toThrow();
  });

  it('treats stack and fleet as independent lanes', () => {
    const { svc } = makeService();
    svc.start('fleet-up');
    expect(() => svc.start('reconcile')).not.toThrow();
  });

  it('rejects an unknown op with NotFound', () => {
    const { svc } = makeService();
    expect(() => svc.start('nonsense')).toThrow(NotFoundException);
  });
});

describe('StackService scenario stack lease', () => {
  function leased() {
    const scenarios = new ScenarioLeaseService();
    scenarios.acquire({ kind: 'stack', scenarioRunId: 'sr1', label: 'netris-agent-upgrade', nodeIndex: null });
    return { scenarios, ...makeService({ gate: scenarios }) };
  }

  it('refuses a lifecycle op for any caller but the scenario that holds the stack lease', () => {
    const { svc, runner } = leased();
    expect(() => svc.start('reconcile')).toThrow("scenario run 'netris-agent-upgrade' (sr1)");
    expect(() => svc.start('reconcile', false, false, 'other-run')).toThrow(ConflictException);
    expect(runner.create).not.toHaveBeenCalled();
    expect(() => svc.start('reconcile', false, false, 'sr1')).not.toThrow();
  });

  it('passes the lease owner from startRun through to start', async () => {
    const { svc } = leased();
    await expect(svc.startRun('reconcile')).rejects.toBeInstanceOf(ConflictException);
    await expect(svc.startRun('reconcile', {}, 'sr1')).resolves.toBe('created-reconcile');
  });

  it('lets a read-only op run while a scenario holds the stack lease', () => {
    const { svc } = leased();
    expect(() => svc.start('db-drift')).not.toThrow();
  });

  it('admits lifecycle ops again once the scenario releases the stack lease', () => {
    const { svc, scenarios } = leased();
    scenarios.release('sr1');
    expect(() => svc.start('reconcile')).not.toThrow();
  });
});

describe('StackService db ops — drift check + migrate deploy', () => {
  it('exposes both db ops as non-destructive stack-section ops', () => {
    const { svc } = makeService();
    const drift = svc.ops().find((o) => o.id === 'db-drift');
    const migrate = svc.ops().find((o) => o.id === 'db-migrate-deploy');
    expect(drift?.section).toBe('stack');
    expect(drift?.group).toBe('status');
    expect(drift?.destructive).toBe(false);
    expect(migrate?.section).toBe('stack');
    expect(migrate?.group).toBe('bringup');
    expect(migrate?.destructive).toBe(false);
  });

  it('runs db:drift via pnpm --filter @repo/database with the resolved DATABASE_URL and repo cwd', async () => {
    const { svc, runner } = makeService();

    svc.start('db-drift');
    await waitForFinalization(runner);

    const call = runner.spawn.mock.calls.find((c) => Array.isArray(c[2]) && c[2].includes('db:drift'));
    expect(call).toBeDefined();
    expect(call?.[1]).toBe('pnpm');
    expect(call?.[2]).toEqual(['--filter', '@repo/database', 'db:drift']);
    expect(typeof call?.[3]?.DATABASE_URL).toBe('string');
    expect(call?.[3]?.DATABASE_URL).toBeTruthy();
    expect(call?.[4]).toEqual({ cwd: '/repo' });
  });

  it('finalizes non-zero and flags schema drift on exit 2', async () => {
    const { svc, runner } = makeService();
    runner.spawn.mockResolvedValue(2);

    svc.start('db-drift');
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(2);
    const log = runner.emit.mock.calls.map((c) => c[1]).join('');
    expect(log).toMatch(/schema differs/);
  });

  it('reports a clean schema on exit 0', async () => {
    const { svc, runner } = makeService();

    svc.start('db-drift');
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(0);
    const log = runner.emit.mock.calls.map((c) => c[1]).join('');
    expect(log).toMatch(/live schema matches/);
  });

  it('aborts db-drift (exit 1, no spawn) when the hub checkout path is unset', async () => {
    const { svc, runner, repoBranch } = makeService();
    repoBranch.repoPath.mockReturnValue(undefined);

    svc.start('db-drift');
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    expect(runner.spawn).not.toHaveBeenCalled();
    const log = runner.emit.mock.calls.map((c) => c[1]).join('');
    expect(log).toMatch(/HUB_REPO_PATH/);
  });

  it('runs db:migrate:deploy via pnpm --filter @repo/database with the resolved DATABASE_URL and repo cwd', async () => {
    const { svc, runner } = makeService();

    svc.start('db-migrate-deploy');
    await waitForFinalization(runner);

    const call = runner.spawn.mock.calls.find((c) => Array.isArray(c[2]) && c[2].includes('db:migrate:deploy'));
    expect(call).toBeDefined();
    expect(call?.[1]).toBe('pnpm');
    expect(call?.[2]).toEqual(['--filter', '@repo/database', 'db:migrate:deploy']);
    expect(typeof call?.[3]?.DATABASE_URL).toBe('string');
    expect(call?.[3]?.DATABASE_URL).toBeTruthy();
    expect(call?.[4]).toEqual({ cwd: '/repo' });
    expect(runner.finalize.mock.calls[0][1]).toBe(0);
  });

  it('aborts db-migrate-deploy (exit 1, no spawn) when the hub checkout path is unset', async () => {
    const { svc, runner, repoBranch } = makeService();
    repoBranch.repoPath.mockReturnValue(undefined);

    svc.start('db-migrate-deploy');
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    expect(runner.spawn).not.toHaveBeenCalled();
  });

  it('serializes db-migrate-deploy (bringup) against an in-flight stack lifecycle op', () => {
    const { svc } = makeService();
    svc.start('reconcile');
    expect(() => svc.start('db-migrate-deploy')).toThrow(ConflictException);
  });

  it('does not block db-drift (status) on an in-flight stack lifecycle op', () => {
    const { svc } = makeService();
    svc.start('reconcile');
    expect(() => svc.start('db-drift')).not.toThrow();
  });

  it('nuke hint points at the in-cockpit DB migrate deploy path', async () => {
    const { svc, runner, pc } = makeService();
    pc.listAll.mockResolvedValue([{ name: 'postgres', status: 'Running' }]);

    svc.start('nuke');
    await waitForFinalization(runner);

    const log = runner.emit.mock.calls.map((c) => c[1]).join('');
    expect(log).toMatch(/DB migrate deploy/);
  });
});

describe('StackService cancellation-aware orchestration', () => {
  it('does not bring the control plane back up when a restart is cancelled mid-teardown', async () => {
    const { svc, runner, pc, redeploy, createdRuns } = makeService();
    pc.stopAndWait.mockImplementation(() => {
      const run = createdRuns[0];
      if (run) run.cancelled = true;
      return Promise.resolve(true);
    });
    svc.start('restart');
    await waitForFinalization(runner);
    expect(redeploy.stopAll).toHaveBeenCalled();
    const spawnedReconcile = runner.spawn.mock.calls.some((c) => c[1] === 'stack-reconcile');
    expect(spawnedReconcile).toBe(false);
  });
});

describe('StackService up op — readiness', () => {
  it('the lab up op reports a not-ready bring-up', async () => {
    const { svc, runner } = makeService();
    runner.spawn.mockImplementation((_run: RunState, cmd: string) =>
      Promise.resolve(cmd === 'stack-reconcile' ? 1 : 0),
    );

    svc.start('up');
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(75);
    expect(runner.emit.mock.calls.map((c) => c[1]).join('')).toContain('not ready');
  });

  it('names a failed init task even when the reconcile passed', async () => {
    const { svc, runner, pc } = makeService();
    const dir = mkdtempSync(join(tmpdir(), 'lab-up-task-logs-'));
    writeFileSync(join(dir, 'hub:migrate.log'), 'migration 0042 failed\n');
    writeFileSync(join(dir, 'hub:migrate.status'), '1\n');
    pc.taskLogDir.mockReturnValue(dir);
    pc.socketMtimeMs.mockReturnValue(1_000);
    pc.tailFileLast.mockReturnValue('migration 0042 failed');

    svc.start('up');
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(75);
    expect(runner.emit.mock.calls.map((c) => c[1]).join('')).toContain('init task hub:migrate exited 1');
  });

  it('passes a ready bring-up with the seed exit code', async () => {
    const { svc, runner } = makeService();

    svc.start('up');
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(0);
  });
});

describe('StackService controllableIds refresh guard', () => {
  it('preserves stale controllable ids when catalogOrEmpty returns an empty map (build failure)', async () => {
    const { svc, pc, rendered } = makeService();
    pc.listAll.mockResolvedValue([{ name: 'postgres', status: 'Running' }]);
    await svc.state();
    expect(() => svc.streamDatastoreLog('postgres')).not.toThrow(NotFoundException);

    rendered.catalogOrEmpty.mockResolvedValue(new Map());
    await svc.state();
    expect(() => svc.streamDatastoreLog('postgres')).not.toThrow(NotFoundException);
  });

  it('clears controllable ids when a valid catalog has no datastore/fleet entries', async () => {
    const { svc, pc, rendered } = makeService();
    pc.listAll.mockResolvedValue([{ name: 'postgres', status: 'Running' }]);
    await svc.state();
    expect(() => svc.streamDatastoreLog('postgres')).not.toThrow(NotFoundException);

    rendered.catalogOrEmpty.mockResolvedValue(
      new Map([['hub', { namespace: 'control', label: 'Hub', port: 3000, disabled: false }]]),
    );
    pc.listAll.mockResolvedValue([]);
    await svc.state();
    expect(() => svc.streamDatastoreLog('postgres')).toThrow(NotFoundException);
  });
});

describe('StackService teardown safety on catalog failure', () => {
  it('nuke refuses to wipe (and stops nothing) when the catalog cannot be built', async () => {
    const { svc, runner, pc, rendered } = makeService();
    rendered.catalog.mockRejectedValue(new Error('devenv build failed'));
    pc.listAll.mockResolvedValue([{ name: 'postgres', status: 'Running' }]);

    svc.start('nuke');
    await waitForFinalization(runner);

    expect(pc.stopAndWait).not.toHaveBeenCalled();
    expect(runner.spawn.mock.calls.some((c) => c[1] === 'stack-wipe-data')).toBe(false);
  });

  it('nuke proceeds to the wipe when the catalog resolves (teardown succeeds)', async () => {
    const { svc, runner, pc } = makeService();
    pc.listAll.mockResolvedValue([{ name: 'postgres', status: 'Running' }]);

    svc.start('nuke');
    await waitForFinalization(runner);

    const wipeCall = runner.spawn.mock.calls.find((c) => c[1] === 'stack-wipe-data');
    expect(wipeCall).toBeDefined();
    for (const id of ['postgres', 'redis', 'nginx', 'thanos']) {
      expect(pc.stopAndWait).toHaveBeenCalledWith(id);
    }
    const wipeInvoke = runner.spawn.mock.invocationCallOrder[runner.spawn.mock.calls.indexOf(wipeCall!)];
    const lastStopInvoke = Math.max(...pc.stopAndWait.mock.invocationCallOrder);
    expect(lastStopInvoke).toBeLessThan(wipeInvoke);
  });

  it('nuke refuses the wipe (non-zero) when a datastore never reaches a stopped state', async () => {
    const { svc, runner, pc } = makeService();
    pc.stopAndWait.mockImplementation((name: string) => Promise.resolve(name !== 'redis'));

    svc.start('nuke');
    await waitForFinalization(runner);

    expect(runner.spawn.mock.calls.some((c) => c[1] === 'stack-wipe-data')).toBe(false);
    expect(runner.finalize.mock.calls[0][1]).toBe(1);
  });

  it('down finalizes non-zero when a datastore never reaches a stopped state', async () => {
    const { svc, runner, pc } = makeService();
    pc.stopAndWait.mockResolvedValue(false);

    svc.start('down');
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    const log = runner.emit.mock.calls.map((c) => c[1]).join('');
    expect(log).toMatch(/did not reach a stopped state/);
  });

  it('nuke refuses the wipe when one stopAndWait rejects while the others stop cleanly', async () => {
    const { svc, runner, pc } = makeService();
    pc.stopAndWait.mockImplementation((name: string) =>
      name === 'redis' ? Promise.reject(new Error('pc socket gone')) : Promise.resolve(true),
    );

    svc.start('nuke');
    await waitForFinalization(runner);

    expect(runner.spawn.mock.calls.some((c) => c[1] === 'stack-wipe-data')).toBe(false);
    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    const log = runner.emit.mock.calls.map((c) => c[1]).join('');
    expect(log).toMatch(/redis did not reach a stopped state/);
    expect(log).toMatch(/postgres stopped/);
  });

  it('down bails promptly when cancelled while a stopAndWait hangs', async () => {
    const { svc, runner, pc, createdRuns } = makeService();
    pc.stopAndWait.mockImplementation(() => new Promise<boolean>(() => {}));

    svc.start('down');
    await vi.waitFor(() => expect(pc.stopAndWait).toHaveBeenCalled());
    createdRuns[0]!.cancelled = true;
    await vi.waitFor(() => expect(runner.finalize).toHaveBeenCalled(), { timeout: 2_000 });

    const log = runner.emit.mock.calls.map((c) => c[1]).join('');
    expect(log).toMatch(/\[teardown\] cancelled/);
    expect(log).not.toMatch(/did not reach a stopped state/);
  });
});

describe('StackService fleet-apply op', () => {
  it('exposes a non-destructive fleet-apply op', () => {
    const { svc } = makeService();
    const op = svc.ops().find((o) => o.id === 'fleet-apply');
    expect(op).toBeDefined();
    expect(op?.section).toBe('fleet');
    expect(op?.destructive).toBe(false);
  });

  it('serializes fleet-apply against fleet-rebuild in the same lane', () => {
    const { svc } = makeService();
    svc.start('fleet-apply');
    expect(() => svc.start('fleet-rebuild')).toThrow();
  });

  it('blocks fleet-apply (exit 1, no engine spawn) while a fleet plane change is pending', async () => {
    const { svc, runner, rendered, fleet } = makeService();
    fleet.planesChangePending.mockReturnValue(true);

    svc.start('fleet-apply');
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    expect(rendered.refreshFleetYaml).not.toHaveBeenCalled();
    const spawnedApply = runner.spawnPty.mock.calls.some(
      (c) => Array.isArray(c[2]) && c[2].join(' ').includes('local.fleet apply'),
    );
    expect(spawnedApply).toBe(false);
    const log = runner.emit.mock.calls.map((c) => c[1]).join('');
    expect(log).toMatch(/fleet plane change is pending/);
  });
});

describe('StackService fleet-apply — within-bm roster steps (F3)', () => {
  const NOOP_PLAN = {
    fallbackFullRebuild: false,
    reason: null,
    dataLoss: false,
    etaSec: 0,
    items: [],
  };
  const spyNoopPlan = (svc: StackService) => stubPlan(svc, NOOP_PLAN);

  const journalSpy = (svc: StackService) =>
    vi.spyOn(svc as unknown as { journalPhase: (r: unknown, p: string) => void }, 'journalPhase');

  it('runs the bm host steps (seal), restarts the spoke, journals done, busts the cache', async () => {
    const { svc, runner, pc, overlay, rendered, fleet } = makeService();
    rendered.refreshFleetYaml.mockResolvedValue('/repo/fleet.yml');
    overlay.planes.mockReturnValue(BM_ONLY);
    fleet.planesChangePending.mockReturnValue(false);
    pc.listAll.mockResolvedValue([{ name: 'spoke', status: 'Running', is_ready: 'Ready' }]);
    const journal = journalSpy(svc);
    spyNoopPlan(svc);

    svc.start('fleet-apply');
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(0);
    expect(runner.spawn.mock.calls.some((c) => c[1] === 'pnpm' && c[2].includes('seed:baremetal-bmc'))).toBe(true);
    expect(pc.restartAndWait).toHaveBeenCalledWith('spoke');
    expect(journal).toHaveBeenCalledWith(expect.anything(), 'done');
    expect(fleet.invalidatePending).toHaveBeenCalled();
  });

  it('records what a fleet apply reached, from the overlay it started with', async () => {
    const { svc, runner, pc, overlay, rendered, fleet, createdRuns } = makeService();
    rendered.refreshFleetYaml.mockResolvedValue('/repo/fleet.yml');
    overlay.planes.mockReturnValue(VM_ONLY);
    fleet.planesChangePending.mockReturnValue(false);
    pc.listAll.mockResolvedValue([{ name: 'spoke', status: 'Running', is_ready: 'Ready' }]);
    const before = { 'stackDefaults.spoke.LOG_LEVEL': 'warn' };
    overlay.overlayEntries.mockReturnValueOnce(before);
    spyNoopPlan(svc);

    svc.start('fleet-apply');
    await waitForFinalization(runner);

    expect(overlay.recordApplied).toHaveBeenCalledWith(['inert', 'auto', 'fleet-op'], createdRuns[0].runId, before);
  });

  it('records nothing when the engine apply fails', async () => {
    const { svc, runner, overlay, rendered, fleet } = makeService();
    rendered.refreshFleetYaml.mockResolvedValue('/repo/fleet.yml');
    overlay.planes.mockReturnValue(VM_ONLY);
    fleet.planesChangePending.mockReturnValue(false);
    runner.spawnPty.mockResolvedValue(1);
    spyNoopPlan(svc);

    svc.start('fleet-apply');
    await waitForFinalization(runner);

    expect(overlay.recordApplied).not.toHaveBeenCalled();
  });

  it('runs the bm host steps on fleet-apply when both planes are on', async () => {
    const { svc, runner, pc, overlay, rendered, fleet } = makeService();
    rendered.refreshFleetYaml.mockResolvedValue('/repo/fleet.yml');
    overlay.planes.mockReturnValue(BOTH);
    fleet.planesChangePending.mockReturnValue(false);
    pc.listAll.mockResolvedValue([{ name: 'spoke', status: 'Running', is_ready: 'Ready' }]);
    spyNoopPlan(svc);

    svc.start('fleet-apply');
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(0);
    expect(runner.spawn.mock.calls.some((c) => c[1] === 'pnpm' && c[2].includes('seed:baremetal-bmc'))).toBe(true);
    expect(pc.restartAndWait).toHaveBeenCalledWith('spoke');
  });

  it('passes the sim-gate env to the seal, which refuses to run without it', async () => {
    const { svc, runner, pc, overlay, rendered, fleet } = makeService();
    rendered.refreshFleetYaml.mockResolvedValue('/repo/fleet.yml');
    overlay.planes.mockReturnValue(BM_ONLY);
    fleet.planesChangePending.mockReturnValue(false);
    pc.listAll.mockResolvedValue([{ name: 'spoke', status: 'Running', is_ready: 'Ready' }]);
    spyNoopPlan(svc);

    svc.start('fleet-apply');
    await waitForFinalization(runner);

    const seal = runner.spawn.mock.calls.find((c) => c[1] === 'pnpm' && c[2].includes('seed:baremetal-bmc'));
    expect(seal).toBeDefined();
    expect(seal?.[3]).toMatchObject({
      LOCAL_SIMULATION_ENABLED: 'true',
      HH_ENV: expect.any(String),
      DATABASE_URL: expect.any(String),
    });
  });

  it('passes the live hub zone key to the seal so it can seal instead of skipping', async () => {
    vi.stubEnv('HYDRAOS_HUB_PRIVATE_KEY', '');
    const { svc, runner, pc, overlay, rendered, fleet } = makeService();
    rendered.refreshFleetYaml.mockResolvedValue('/repo/fleet.yml');
    overlay.planes.mockReturnValue(BM_ONLY);
    fleet.planesChangePending.mockReturnValue(false);
    pc.listAll.mockResolvedValue([{ name: 'spoke', status: 'Running', is_ready: 'Ready' }]);
    spyNoopPlan(svc);

    svc.start('fleet-apply');
    await waitForFinalization(runner);

    expect(pc.processInfo).toHaveBeenCalledWith('hub-api');
    const seal = runner.spawn.mock.calls.find((c) => c[1] === 'pnpm' && c[2].includes('seed:baremetal-bmc'));
    expect(seal?.[3]).toMatchObject({ HYDRAOS_HUB_PRIVATE_KEY: 'zone-key' });
  });

  it('omits the zone key when the live hub has none, rather than passing an empty one', async () => {
    vi.stubEnv('HYDRAOS_HUB_PRIVATE_KEY', '');
    const { svc, runner, pc, overlay, rendered, fleet } = makeService();
    rendered.refreshFleetYaml.mockResolvedValue('/repo/fleet.yml');
    overlay.planes.mockReturnValue(BM_ONLY);
    fleet.planesChangePending.mockReturnValue(false);
    pc.listAll.mockResolvedValue([{ name: 'spoke', status: 'Running', is_ready: 'Ready' }]);
    pc.processInfo.mockResolvedValue({ environment: [] });
    spyNoopPlan(svc);

    svc.start('fleet-apply');
    await waitForFinalization(runner);

    const seal = runner.spawn.mock.calls.find((c) => c[1] === 'pnpm' && c[2].includes('seed:baremetal-bmc'));
    expect(seal?.[3]).not.toHaveProperty('HYDRAOS_HUB_PRIVATE_KEY');
  });

  it('converges bare-metal roster drift when the engine defers with exit 3', async () => {
    const { svc, runner, pc, overlay, rendered, fleet } = makeService();
    rendered.refreshFleetYaml.mockResolvedValue('/repo/fleet.yml');
    overlay.planes.mockReturnValue(BM_ONLY);
    fleet.planesChangePending.mockReturnValue(false);
    pc.listAll.mockResolvedValue([{ name: 'spoke', status: 'Running', is_ready: 'Ready' }]);
    spyNoopPlan(svc);
    vi.spyOn(svc as unknown as { startFleetProcess: () => Promise<number> }, 'startFleetProcess').mockResolvedValue(0);
    runner.spawnPty.mockImplementation((_r: RunState, _cmd: string, args: string[]) =>
      Promise.resolve(args.includes('apply') ? 3 : 0),
    );

    svc.start('fleet-apply');
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(0);
    expect(runner.spawn.mock.calls.some((c) => c[1] === 'bash' && String(c[2]).includes('sql-seed-run.sh'))).toBe(true);
    expect(pc.stopAndWait).toHaveBeenCalledWith('fleet');
    expect(runner.emit.mock.calls.map((c) => String(c[1])).join('')).toMatch(/bare-metal roster applied/);
  });

  const rosterDriftService = (planes: FleetPlanes = BM_ONLY) => {
    const ctx = makeService();
    ctx.rendered.refreshFleetYaml.mockResolvedValue('/repo/fleet.yml');
    ctx.overlay.planes.mockReturnValue(planes);
    ctx.fleet.planesChangePending.mockReturnValue(false);
    ctx.pc.listAll.mockResolvedValue([{ name: 'spoke', status: 'Running', is_ready: 'Ready' }]);
    spyNoopPlan(ctx.svc);
    ctx.runner.spawnPty.mockImplementation((_r: RunState, _cmd: string, args: string[]) =>
      Promise.resolve(args.includes('apply') ? 3 : 0),
    );
    return ctx;
  };

  it('converges bare-metal roster drift on exit 3 when both planes are on', async () => {
    const { svc, runner, pc } = rosterDriftService(BOTH);
    vi.spyOn(svc as unknown as { startFleetProcess: () => Promise<number> }, 'startFleetProcess').mockResolvedValue(0);

    svc.start('fleet-apply');
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(0);
    expect(runner.spawn.mock.calls.some((c) => c[1] === 'bash' && String(c[2]).includes('sql-seed-run.sh'))).toBe(true);
    expect(pc.stopAndWait).toHaveBeenCalledWith('fleet');
    expect(runner.emit.mock.calls.map((c) => String(c[1])).join('')).toMatch(/bare-metal roster applied/);
  });

  it('aborts the roster convergence when the fleet anchor will not stop', async () => {
    const { svc, runner, pc, fleet } = rosterDriftService();
    pc.stopAndWait.mockImplementation((name: string) => Promise.resolve(name !== 'fleet'));
    const journal = journalSpy(svc);

    svc.start('fleet-apply');
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    expect(runner.emit.mock.calls.map((c) => String(c[1])).join('')).toMatch(/fleet anchor did not stop in time/);
    expect(journal).not.toHaveBeenCalledWith(expect.anything(), 'done');
    expect(fleet.pending).not.toHaveBeenCalled();
  });

  it('journals failed, not done, when the anchor never commits the manifest', async () => {
    vi.useFakeTimers();
    try {
      const { svc, runner, fleet } = rosterDriftService();
      fleet.pending.mockResolvedValue({
        inSync: false,
        severity: 'hot-appliable',
        desiredDigest: '',
        appliedDigest: null,
        appliedAt: null,
        summary: { added: 0, removed: 0, changed: 1, unchanged: 0 },
        nodes: { added: [], removed: [], changed: [] },
        network: { changed: false, fields: [] },
        note: null,
      });
      vi.spyOn(svc as unknown as { startFleetProcess: () => Promise<number> }, 'startFleetProcess').mockResolvedValue(
        0,
      );
      const journal = journalSpy(svc);

      svc.start('fleet-apply');
      await vi.advanceTimersByTimeAsync(241_000);
      await waitForFinalization(runner);

      expect(runner.finalize.mock.calls[0][1]).toBe(1);
      expect(journal).toHaveBeenCalledWith(expect.anything(), 'failed');
      expect(journal).not.toHaveBeenCalledWith(expect.anything(), 'done');
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops waiting for the manifest as soon as the run is cancelled', async () => {
    vi.useFakeTimers();
    try {
      const { svc, runner, fleet, createdRuns } = rosterDriftService();
      let polls = 0;
      fleet.pending.mockImplementation(() => {
        polls += 1;
        if (polls === 2) {
          const run = createdRuns[0];
          if (run) run.cancelled = true;
        }
        return Promise.resolve({
          inSync: false,
          severity: 'hot-appliable',
          desiredDigest: '',
          appliedDigest: null,
          appliedAt: null,
          summary: { added: 0, removed: 0, changed: 1, unchanged: 0 },
          nodes: { added: [], removed: [], changed: [] },
          network: { changed: false, fields: [] },
          note: null,
        });
      });
      vi.spyOn(svc as unknown as { startFleetProcess: () => Promise<number> }, 'startFleetProcess').mockResolvedValue(
        0,
      );

      svc.start('fleet-apply');
      await vi.advanceTimersByTimeAsync(241_000);

      await waitForFinalization(runner);
      expect(runner.emit.mock.calls.map((c) => String(c[1])).join('')).toMatch(/cancelled while waiting/);
      expect(polls).toBeLessThan(10);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves a vm-only engine exit 3 as a failure instead of converging it', async () => {
    const { svc, runner, overlay, rendered, fleet } = makeService();
    rendered.refreshFleetYaml.mockResolvedValue('/repo/fleet.yml');
    overlay.planes.mockReturnValue(VM_ONLY);
    fleet.planesChangePending.mockReturnValue(false);
    spyNoopPlan(svc);
    runner.spawnPty.mockResolvedValue(3);

    svc.start('fleet-apply');
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(3);
    expect(runner.emit.mock.calls.map((c) => String(c[1])).join('')).not.toMatch(/roster drift/);
  });

  it('aborts with a clear message when the spoke will not stop, instead of health-gating a dead process', async () => {
    const { svc, runner, pc, overlay, rendered, fleet } = makeService();
    rendered.refreshFleetYaml.mockResolvedValue('/repo/fleet.yml');
    overlay.planes.mockReturnValue(BM_ONLY);
    fleet.planesChangePending.mockReturnValue(false);
    pc.restartAndWait.mockResolvedValue(false);
    spyNoopPlan(svc);

    svc.start('fleet-apply');
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    expect(runner.emit.mock.calls.map((c) => String(c[1])).join('')).toMatch(/spoke restart failed/);
  });

  it('runs NONE of the bm host steps on a vm-only apply', async () => {
    const { svc, runner, pc, overlay, rendered, fleet } = makeService();
    rendered.refreshFleetYaml.mockResolvedValue('/repo/fleet.yml');
    overlay.planes.mockReturnValue(VM_ONLY);
    fleet.planesChangePending.mockReturnValue(false);
    spyNoopPlan(svc);

    svc.start('fleet-apply');
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(0);
    expect(runner.spawn.mock.calls.some((c) => c[1] === 'pnpm' && c[2].includes('seed:baremetal-bmc'))).toBe(false);
    expect(pc.restartAndWait).not.toHaveBeenCalled();
  });

  it('blocks fleet-apply entirely when a plane flip is still pending (desired bm, applied vm)', async () => {
    const { svc, runner, overlay, rendered, fleet } = makeService();
    rendered.refreshFleetYaml.mockResolvedValue('/repo/fleet.yml');
    overlay.planes.mockReturnValue(BM_ONLY);
    fleet.planesChangePending.mockReturnValue(true);
    spyNoopPlan(svc);

    svc.start('fleet-apply');
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    expect(rendered.refreshFleetYaml).not.toHaveBeenCalled();
    const log = runner.emit.mock.calls.map((c) => c[1]).join('');
    expect(log).toMatch(/fleet plane change is pending/);
  });

  it('leaves the pending cache intact (retry path) + journals failed when a bm host step fails', async () => {
    const { svc, runner, pc, overlay, rendered, fleet } = makeService();
    rendered.refreshFleetYaml.mockResolvedValue('/repo/fleet.yml');
    overlay.planes.mockReturnValue(BM_ONLY);
    fleet.planesChangePending.mockReturnValue(false);
    runner.spawn.mockImplementation((_r, cmd: string) => Promise.resolve(cmd === 'pnpm' ? 1 : 0));
    const journal = journalSpy(svc);
    spyNoopPlan(svc);

    svc.start('fleet-apply');
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    expect(journal).toHaveBeenCalledWith(expect.anything(), 'failed');
    expect(fleet.invalidatePending).not.toHaveBeenCalled();
    expect(pc.restartAndWait).not.toHaveBeenCalled();
  });
});

describe('StackService fleet log streaming', () => {
  it('fleet-down follows the fleet log from the pre-op offset and emits CRLF-rewritten lines', async () => {
    const { svc, runner, pc } = makeService();
    const logPath = join(mkdtempSync(join(tmpdir(), 'lab-fleet-log-')), 'fleet.log');
    writeFileSync(logPath, 'pre-op\n');
    pc.logFile.mockReturnValue(logPath);
    pc.followFile.mockReturnValue(of('one\n', 'two\n'));

    svc.start('fleet-down');
    await waitForFinalization(runner);

    expect(pc.followFile).toHaveBeenCalledWith(logPath, { startOffset: 7 });
    const emitted = runner.emit.mock.calls.map((c) => c[1]);
    expect(emitted).toContain('one\r\n');
    expect(emitted).toContain('two\r\n');
    expect(runner.finalize.mock.calls[0][1]).toBe(0);
  });

  it('fleet-down stops the stream once output goes quiet even though followFile never completes', async () => {
    vi.useFakeTimers();
    try {
      const { svc, runner, pc } = makeService();
      const live = new Subject<string>();
      pc.followFile.mockReturnValue(live);

      svc.start('fleet-down');
      await vi.advanceTimersByTimeAsync(0);
      live.next('one\n');
      await vi.advanceTimersByTimeAsync(5_100);

      expect(runner.emit.mock.calls.map((c) => c[1])).toContain('one\r\n');
      expect(runner.finalize).toHaveBeenCalledWith(expect.anything(), 0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fleet-down gives a silent log the full deadline then finalizes cleanly', async () => {
    vi.useFakeTimers();
    try {
      const { svc, runner, pc } = makeService();
      pc.followFile.mockReturnValue(new Subject<string>());

      svc.start('fleet-down');
      await vi.advanceTimersByTimeAsync(14_000);
      expect(runner.finalize).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2_000);

      expect(runner.finalize).toHaveBeenCalledWith(expect.anything(), 0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('StackService fleet-up op', () => {
  it('counts a fleet process reported Launched as running and never falls back to a direct fleet up', async () => {
    vi.useFakeTimers();
    try {
      const { svc, runner, pc, fleetStatus } = makeService();
      pc.listAll.mockResolvedValue([{ name: 'fleet', status: 'Launched' }]);
      fleetStatus.readProgress.mockReturnValueOnce(null).mockReturnValue(progress());

      svc.start('fleet-up');
      await vi.advanceTimersByTimeAsync(16_000);
      await vi.advanceTimersByTimeAsync(121_000);

      expect(runner.finalize).toHaveBeenCalledWith(expect.anything(), 0);
      expect(runner.spawnPty).not.toHaveBeenCalledWith(expect.anything(), 'python', ['-m', 'local.fleet', 'up']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fleet up on an already-running ready fleet finalizes at once without tailing the fleet log', async () => {
    const { svc, runner, pc, fleetStatus } = makeService();
    pc.listAll.mockResolvedValue([{ name: 'fleet', status: 'Running', is_ready: 'Ready' }]);
    fleetStatus.readProgress.mockReturnValue(progress());

    svc.start('fleet-up');
    await waitForFinalization(runner);

    expect(runner.finalize).toHaveBeenCalledWith(expect.anything(), 0);
    expect(pc.followFile).not.toHaveBeenCalled();
    expect(pc.ensureRunning).not.toHaveBeenCalled();
    expect(runner.emit.mock.calls.map((c) => c[1]).join('')).toContain('[fleet] already running — nothing to start');
  });

  it('fleet-up fails naming the progress error when the supervised up crashes', async () => {
    vi.useFakeTimers();
    try {
      const { svc, runner, pc, fleetStatus } = makeService();
      pc.listAll
        .mockResolvedValueOnce([{ name: 'fleet', status: 'Launched' }])
        .mockResolvedValueOnce([{ name: 'fleet', status: 'Launched' }])
        .mockResolvedValue([{ name: 'fleet', status: 'Error', exit_code: 1 }]);
      fleetStatus.readProgress.mockReturnValue(
        progress({ step: 'daemons', error: 'virsh define failed: domain exists' }),
      );

      svc.start('fleet-up');
      await vi.advanceTimersByTimeAsync(30_000);

      expect(runner.finalize).toHaveBeenCalledWith(expect.anything(), 1);
      expect(runner.emit.mock.calls.map((c) => c[1]).join('')).toContain('virsh define failed: domain exists');
    } finally {
      vi.useRealTimers();
    }
  });

  it('fleet-up fails when the progress record never reaches ready', async () => {
    vi.useFakeTimers();
    try {
      const { svc, runner, pc, fleetStatus } = makeService();
      pc.listAll.mockResolvedValue([{ name: 'fleet', status: 'Running', is_ready: 'Not Ready' }]);
      fleetStatus.readProgress.mockReturnValue(progress({ step: 'power-on' }));

      svc.start('fleet-up');
      await vi.advanceTimersByTimeAsync(899_000);
      expect(runner.finalize).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(20_000);

      expect(runner.finalize).toHaveBeenCalledWith(expect.anything(), 1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('StackService fleet drift-cache invalidation', () => {
  it('fleet-nuke busts the pending cache after the run settles', async () => {
    const { svc, runner, fleet } = makeService();
    svc.start('fleet-nuke');
    await waitForFinalization(runner);
    expect(fleet.invalidatePending).toHaveBeenCalled();
  });

  it('fleet-rebuild busts the pending cache even when the nuke phase fails', async () => {
    const { svc, runner, rendered, fleet } = makeService();
    fleet.planesChangePending.mockReturnValue(false);
    rendered.refreshFleetYaml.mockResolvedValue('/tmp/fleet.yaml');
    runner.spawnPty.mockResolvedValue(2);
    svc.start('fleet-rebuild');
    await waitForFinalization(runner);
    expect(runner.spawnPty).not.toHaveBeenCalledWith(
      expect.anything(),
      'python',
      ['-m', 'local.fleet', 'init'],
      expect.anything(),
    );
    expect(fleet.invalidatePending).toHaveBeenCalled();
  });
});

describe('StackService fleet apply/rebuild — the spoke re-reads a moved network', () => {
  const NETWORK_PLAN = {
    fallbackFullRebuild: true,
    reason: 'network changed (bmc_cidr) — addresses may move, full rebuild required',
    dataLoss: false,
    etaSec: 90,
    items: [
      {
        name: 'network',
        action: 'full-rebuild-required',
        reason: 'network changed (bmc_cidr) — addresses may move, full rebuild required',
        fields: ['bmc_cidr'],
        etaSec: 90,
        dataLoss: false,
      },
    ],
  };
  const NOOP_PLAN = { fallbackFullRebuild: false, reason: null, dataLoss: false, etaSec: 0, items: [] };
  const vmService = (plan: typeof NETWORK_PLAN | typeof NOOP_PLAN) => {
    const ctx = makeService();
    ctx.rendered.refreshFleetYaml.mockResolvedValue('/repo/fleet.yml');
    ctx.overlay.planes.mockReturnValue(VM_ONLY);
    ctx.fleet.planesChangePending.mockReturnValue(false);
    ctx.pc.listAll.mockResolvedValue([{ name: 'spoke', status: 'Running', is_ready: 'Ready' }]);
    stubPlan(ctx.svc, plan);
    vi.spyOn(ctx.svc as unknown as { startFleetProcess: () => Promise<number> }, 'startFleetProcess').mockResolvedValue(
      0,
    );
    return ctx;
  };

  it('restarts the spoke after an apply that moves the network, and records the network class', async () => {
    const { svc, runner, pc, overlay, createdRuns } = vmService(NETWORK_PLAN);

    svc.start('fleet-apply', true);
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(0);
    expect(pc.restartAndWait).toHaveBeenCalledWith('spoke');
    expect(overlay.recordApplied).toHaveBeenCalledWith(
      APPLY_SATISFIES['fleet-net'],
      createdRuns[0].runId,
      expect.anything(),
    );
  });

  it('restarts the spoke while a network save is pending, though the engine network already matches', async () => {
    const { svc, runner, pc, overlay } = vmService(NOOP_PLAN);
    overlay.pendingClasses.mockReturnValue(['fleet-net']);

    svc.start('fleet-apply');
    await waitForFinalization(runner);

    expect(pc.restartAndWait).toHaveBeenCalledWith('spoke');
    expect(overlay.recordApplied.mock.calls[0][0]).toEqual(APPLY_SATISFIES['fleet-net']);
  });

  it('leaves the spoke alone when the network stays put', async () => {
    const { svc, runner, pc, overlay } = vmService(NOOP_PLAN);

    svc.start('fleet-apply');
    await waitForFinalization(runner);

    expect(pc.restartAndWait).not.toHaveBeenCalled();
    expect(overlay.recordApplied.mock.calls[0][0]).toEqual(APPLY_SATISFIES['fleet-op']);
  });

  it('fails the apply and records nothing when the spoke does not come back', async () => {
    const { svc, runner, pc, overlay } = vmService(NETWORK_PLAN);
    pc.restartAndWait.mockResolvedValue(false);

    svc.start('fleet-apply', true);
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    expect(overlay.recordApplied).not.toHaveBeenCalled();
  });

  it('restarts the spoke before a rebuild powers the fleet on, when the rebuild moves the network', async () => {
    const { svc, runner, pc, overlay, createdRuns } = vmService(NETWORK_PLAN);
    const powerOn = vi
      .spyOn(svc as unknown as { startFleetProcess: () => Promise<number> }, 'startFleetProcess')
      .mockResolvedValue(0);

    svc.start('fleet-rebuild');
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(0);
    expect(pc.restartAndWait).toHaveBeenCalledWith('spoke');
    expect(pc.restartAndWait.mock.invocationCallOrder[0]).toBeLessThan(powerOn.mock.invocationCallOrder[0]);
    expect(overlay.recordApplied).toHaveBeenCalledWith(
      APPLY_SATISFIES['fleet-net'],
      createdRuns[0].runId,
      expect.anything(),
    );
  });

  it('rebuilds without a spoke restart or a record when the network stays put', async () => {
    const { svc, runner, pc, overlay } = vmService(NOOP_PLAN);
    vi.spyOn(svc as unknown as { startFleetProcess: () => Promise<number> }, 'startFleetProcess').mockResolvedValue(0);

    svc.start('fleet-rebuild');
    await waitForFinalization(runner);

    expect(pc.restartAndWait).not.toHaveBeenCalled();
    expect(overlay.recordApplied).not.toHaveBeenCalled();
  });

  const haService = (plan: typeof NETWORK_PLAN | typeof NOOP_PLAN) => {
    const ctx = vmService(plan);
    ctx.pc.list.mockResolvedValue([
      { name: 'spoke', status: 'Running' },
      { name: 'spoke-1', status: 'Running' },
      { name: 'hub-api', status: 'Running' },
    ]);
    ctx.pc.listAll.mockResolvedValue([
      { name: 'spoke', status: 'Running', is_ready: 'Ready' },
      { name: 'spoke-1', status: 'Running', is_ready: 'Ready' },
      { name: 'hub-api', status: 'Running', is_ready: 'Ready' },
    ]);
    ctx.overlay.labBridges.mockReturnValue([{ proc: 'spoke' }, { proc: 'spoke-1' }]);
    return ctx;
  };

  it('restarts every bridge process on a network apply, not only the first spoke', async () => {
    const { svc, runner, pc, overlay } = haService(NETWORK_PLAN);

    svc.start('fleet-apply', true);
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(0);
    expect(pc.restartAndWait.mock.calls.map((c) => c[0])).toEqual(['spoke', 'spoke-1']);
    expect(overlay.recordApplied.mock.calls[0][0]).toEqual(APPLY_SATISFIES['fleet-net']);
  });

  it('restarts every bridge process before a network rebuild powers the fleet on', async () => {
    const { svc, runner, pc } = haService(NETWORK_PLAN);
    const powerOn = vi
      .spyOn(svc as unknown as { startFleetProcess: () => Promise<number> }, 'startFleetProcess')
      .mockResolvedValue(0);

    svc.start('fleet-rebuild');
    await waitForFinalization(runner);

    expect(pc.restartAndWait.mock.calls.map((c) => c[0])).toEqual(['spoke', 'spoke-1']);
    expect(pc.restartAndWait.mock.invocationCallOrder[1]).toBeLessThan(powerOn.mock.invocationCallOrder[0]);
  });

  it('records no network apply when one bridge does not come back', async () => {
    const { svc, runner, pc, overlay } = haService(NETWORK_PLAN);
    pc.restartAndWait.mockImplementation((name: string) => Promise.resolve(name !== 'spoke-1'));

    svc.start('fleet-apply', true);
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    expect(overlay.recordApplied).not.toHaveBeenCalled();
  });

  it('records no network rebuild when one bridge does not come back', async () => {
    const { svc, runner, pc, overlay } = haService(NETWORK_PLAN);
    pc.restartAndWait.mockImplementation((name: string) => Promise.resolve(name !== 'spoke-1'));
    const powerOn = vi
      .spyOn(svc as unknown as { startFleetProcess: () => Promise<number> }, 'startFleetProcess')
      .mockResolvedValue(0);

    svc.start('fleet-rebuild');
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    expect(overlay.recordApplied).not.toHaveBeenCalled();
    expect(powerOn).not.toHaveBeenCalled();
  });

  it('fails a network apply rather than recording it when no bridge process is supervised', async () => {
    const { svc, runner, pc, overlay } = haService(NETWORK_PLAN);
    pc.list.mockResolvedValue([{ name: 'hub-api', status: 'Running' }]);

    svc.start('fleet-apply', true);
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    expect(overlay.recordApplied).not.toHaveBeenCalled();
  });

  it('records fleet-net after a network-stale apply while spoke-telegraf is down', async () => {
    const { svc, runner, pc, overlay, rendered, createdRuns } = vmService(NETWORK_PLAN);
    (await rendered.catalogOrEmpty()).set('spoke-telegraf', {
      namespace: 'spoke',
      label: 'Bridge telegraf',
      port: null,
      disabled: false,
    });
    pc.list.mockResolvedValue([
      { name: 'spoke', status: 'Running' },
      { name: 'spoke-telegraf', status: 'Completed' },
    ]);
    pc.restartAndWait.mockImplementation((name: string) => Promise.resolve(name !== 'spoke-telegraf'));

    svc.start('fleet-apply', true);
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(0);
    expect(pc.restartAndWait.mock.calls.map((c) => c[0])).toEqual(['spoke']);
    expect(overlay.recordApplied).toHaveBeenCalledWith(
      APPLY_SATISFIES['fleet-net'],
      createdRuns[0].runId,
      expect.anything(),
    );
  });

  const bmDriftService = () => {
    const ctx = haService(NETWORK_PLAN);
    ctx.overlay.planes.mockReturnValue(BM_ONLY);
    ctx.runner.spawnPty.mockImplementation((_r: RunState, _cmd: string, args: string[]) =>
      Promise.resolve(args.includes('apply') ? 3 : 0),
    );
    vi.spyOn(ctx.svc as unknown as { startFleetProcess: () => Promise<number> }, 'startFleetProcess').mockResolvedValue(
      0,
    );
    const journal = vi.spyOn(ctx.svc as unknown as { journalPhase: (r: unknown, p: string) => void }, 'journalPhase');
    return { ...ctx, journal };
  };

  it('restarts every bridge and records the network class when a bare-metal roster drift apply moves the network', async () => {
    const { svc, runner, pc, overlay, journal, createdRuns } = bmDriftService();

    svc.start('fleet-apply', true);
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(0);
    expect(pc.stopAndWait).toHaveBeenCalledWith('fleet');
    expect(pc.restartAndWait.mock.calls.map((c) => c[0])).toEqual(['spoke', 'spoke', 'spoke-1']);
    expect(overlay.recordApplied).toHaveBeenCalledWith(
      APPLY_SATISFIES['fleet-net'],
      createdRuns[0].runId,
      expect.anything(),
    );
    expect(journal.mock.calls.at(-1)?.[1]).toBe('done');
  });

  it('journals failed and records nothing when a bridge does not come back after a bare-metal roster drift apply', async () => {
    const { svc, runner, pc, overlay, journal } = bmDriftService();
    pc.restartAndWait.mockImplementation((name: string) => Promise.resolve(name !== 'spoke-1'));

    svc.start('fleet-apply', true);
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    expect(overlay.recordApplied).not.toHaveBeenCalled();
    expect(journal).not.toHaveBeenCalledWith(expect.anything(), 'done');
    expect(journal.mock.calls.at(-1)?.[1]).toBe('failed');
  });
});

describe('StackService fleet apply/rebuild — abort on refresh failure', () => {
  it('aborts fleet-apply (exit 1, no engine spawn) when the fleet config cannot be refreshed', async () => {
    const { svc, runner, rendered, fleet } = makeService();
    fleet.planesChangePending.mockReturnValue(false);
    rendered.refreshFleetYaml.mockResolvedValue(null);
    svc.start('fleet-apply');
    await waitForFinalization(runner);
    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    expect(runner.spawnPty).not.toHaveBeenCalled();
  });

  it('aborts fleet-rebuild (exit 1, no engine spawn) when the fleet config cannot be refreshed', async () => {
    const { svc, runner, rendered, fleet } = makeService();
    fleet.planesChangePending.mockReturnValue(false);
    rendered.refreshFleetYaml.mockResolvedValue(null);
    svc.start('fleet-rebuild');
    await waitForFinalization(runner);
    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    expect(runner.spawnPty).not.toHaveBeenCalled();
  });

  it('blocks fleet-rebuild (exit 1) while a fleet plane change is pending — before any refresh/spawn', async () => {
    const { svc, runner, rendered } = makeService();
    svc.start('fleet-rebuild');
    await waitForFinalization(runner);
    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    expect(rendered.refreshFleetYaml).not.toHaveBeenCalled();
    expect(runner.spawnPty).not.toHaveBeenCalled();
  });
});

describe('StackService engine children — this slot, never the slot 0 defaults', () => {
  const SLOT_ENDPOINTS = {
    BRIDGE_ENDPOINT: expect.stringMatching(/^http:\/\/[^/]+:21020$/),
    HUB_ENDPOINT: expect.stringMatching(/^http:\/\/[^/]+:21100$/),
    SIM_HUB_URL: expect.stringMatching(/^http:\/\/[^/]+:21100$/),
  };

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('spawns the fleet-rebuild seed, nuke, withdraw-atoms and init with the spoke and hub of this slot and the staged fleet', async () => {
    vi.stubEnv('HUB_API_PORT_BASE', '21100');
    vi.stubEnv('SPOKE_PORT_BASE', '21020');
    const { svc, runner, rendered, fleet } = makeService();
    fleet.planesChangePending.mockReturnValue(false);
    rendered.refreshFleetYaml.mockResolvedValue('/state/fleet.yaml');
    vi.spyOn(svc as unknown as { startFleetProcess: () => Promise<number> }, 'startFleetProcess').mockResolvedValue(0);

    svc.start('fleet-rebuild');
    await waitForFinalization(runner);

    const calls = [...runner.spawnPty.mock.calls, ...runner.spawn.mock.calls];
    expect(calls.map((c) => c[2].join(' '))).toEqual(
      expect.arrayContaining(['scripts/tasks/sql-seed-run.sh', '-m local.fleet nuke', '-m local.fleet withdraw-atoms', '-m local.fleet init']),
    );
    const envs = calls.map((c) => c[3]);
    expect(envs).toHaveLength(4);
    for (const env of envs) expect(env).toMatchObject({ ...SLOT_ENDPOINTS, LOCAL_FLEET_PATH: '/state/fleet.yaml' });
  });

  it.each(['fleet-down', 'fleet-nuke', 'fleet-status', 'seed', 'reconcile', 'datastores', 'up'])(
    'spawns every %s child with the spoke and hub of this slot',
    async (opId) => {
      vi.stubEnv('HUB_API_PORT_BASE', '21100');
      vi.stubEnv('SPOKE_PORT_BASE', '21020');
      const { svc, runner } = makeService();

      svc.start(opId);
      await waitForFinalization(runner);

      const envs = [...runner.spawnPty.mock.calls, ...runner.spawn.mock.calls].map((c) => c[3]);
      expect(envs.length).toBeGreaterThan(0);
      for (const env of envs) expect(env).toMatchObject(SLOT_ENDPOINTS);
    },
  );

  it('keeps the datastore scope on the reconcile child next to the slot endpoints', async () => {
    vi.stubEnv('HUB_API_PORT_BASE', '21100');
    vi.stubEnv('SPOKE_PORT_BASE', '21020');
    const { svc, runner } = makeService();

    svc.start('datastores');
    await waitForFinalization(runner);

    expect(runner.spawn.mock.calls[0]?.[3]).toMatchObject({ ...SLOT_ENDPOINTS, RECONCILE_SCOPE: 'datastores' });
  });
});

describe('StackService fleet-apply — data-loss authorization (plan recomputed at run time)', () => {
  const DATA_LOSS_PLAN = {
    fallbackFullRebuild: false,
    reason: null,
    dataLoss: true,
    etaSec: 12,
    items: [
      { name: 'cpu-1', action: 'node-disk', reason: 'disk changed', fields: ['disk_gb'], etaSec: 12, dataLoss: true },
    ],
  };
  const spyPlan = (svc: StackService) => stubPlan(svc, DATA_LOSS_PLAN);

  it('aborts (exit 1, no apply spawn) when the recomputed plan wipes a disk but data loss was not authorized', async () => {
    const { svc, runner, rendered, fleet } = makeService();
    fleet.planesChangePending.mockReturnValue(false);
    rendered.refreshFleetYaml.mockResolvedValue('/repo/fleet.yml');
    spyPlan(svc);
    svc.start('fleet-apply');
    await waitForFinalization(runner);
    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    expect(runner.spawnPty).not.toHaveBeenCalled();
  });

  it('runs the destructive apply with --allow-data-loss when the user authorized it', async () => {
    const { svc, runner, rendered, fleet } = makeService();
    fleet.planesChangePending.mockReturnValue(false);
    rendered.refreshFleetYaml.mockResolvedValue('/repo/fleet.yml');
    spyPlan(svc);
    svc.start('fleet-apply', true);
    await vi.waitFor(() => expect(runner.spawnPty).toHaveBeenCalled());
    expect(runner.spawnPty.mock.calls[0][2]).toContain('--allow-data-loss');
  });
});

describe('StackService fleet-apply — full-rebuild authorization (plan recomputed at run time)', () => {
  const FULL_REBUILD_PLAN = {
    fallbackFullRebuild: true,
    reason: 'network changed (cidr) — addresses may move, full rebuild required',
    dataLoss: false,
    etaSec: 90,
    items: [
      {
        name: 'network',
        action: 'full-rebuild-required',
        reason: 'network changed (cidr) — addresses may move, full rebuild required',
        fields: ['cidr'],
        etaSec: 90,
        dataLoss: false,
      },
    ],
  };
  const spyPlan = (svc: StackService, plan: unknown = FULL_REBUILD_PLAN) => stubPlan(svc, plan);

  it('aborts (exit 1, no seed/apply spawn) when the recomputed plan forces a full rebuild but it was not confirmed', async () => {
    const { svc, runner, rendered, fleet } = makeService();
    fleet.planesChangePending.mockReturnValue(false);
    rendered.refreshFleetYaml.mockResolvedValue('/repo/fleet.yml');
    spyPlan(svc);
    svc.start('fleet-apply');
    await waitForFinalization(runner);
    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    expect(runner.spawn).not.toHaveBeenCalled();
    expect(runner.spawnPty).not.toHaveBeenCalled();
  });

  const anchorService = () => {
    const ctx = makeService();
    ctx.fleet.planesChangePending.mockReturnValue(false);
    ctx.rendered.refreshFleetYaml.mockResolvedValue('/repo/fleet.yml');
    ctx.overlay.planes.mockReturnValue(VM_ONLY);
    ctx.pc.listAll.mockResolvedValue([{ name: 'spoke', status: 'Running', is_ready: 'Ready' }]);
    spyPlan(ctx.svc);
    const powerOn = vi
      .spyOn(ctx.svc as unknown as { startFleetProcess: () => Promise<number> }, 'startFleetProcess')
      .mockResolvedValue(0);
    return { ...ctx, powerOn };
  };
  const argsOf = (calls: unknown[][]): string[][] => calls.map((c) => c[2] as string[]);

  it('keeps the engine full rebuild (seed then apply) on a bare-metal posture', async () => {
    const { svc, runner, rendered, fleet } = makeService();
    fleet.planesChangePending.mockReturnValue(false);
    rendered.refreshFleetYaml.mockResolvedValue('/repo/fleet.yml');
    spyPlan(svc);
    svc.start('fleet-apply', true);
    await vi.waitFor(() => expect(runner.spawnPty).toHaveBeenCalled());
    expect(runner.spawn).toHaveBeenCalled();
    expect(runner.spawnPty.mock.calls[0][2]).not.toContain('--allow-data-loss');
  });

  it('fleet-apply routes a confirmed full rebuild through the anchor-owned rebuild and spawns no local.fleet apply', async () => {
    const { svc, runner, pc } = anchorService();

    svc.start('fleet-apply', true);
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(0);
    expect(pc.stopAndWait).toHaveBeenCalledWith('fleet');
    expect(argsOf(runner.spawnPty.mock.calls)).toEqual([
      ['-m', 'local.fleet', 'nuke'],
      ['-m', 'local.fleet', 'init'],
    ]);
    expect([...argsOf(runner.spawnPty.mock.calls), ...argsOf(runner.spawn.mock.calls)].flat()).not.toContain('apply');
  });

  it('fleet-rebuild stops the fleet anchor before the nuke', async () => {
    const { svc, runner, pc } = anchorService();

    svc.start('fleet-rebuild');
    await waitForFinalization(runner);

    const seedOrder = runner.spawn.mock.invocationCallOrder[runner.spawn.mock.calls.findIndex((c) => c[1] === 'bash')];
    const stopOrder = pc.stopAndWait.mock.invocationCallOrder[pc.stopAndWait.mock.calls.findIndex((c) => c[0] === 'fleet')];
    const nukeOrder = runner.spawnPty.mock.invocationCallOrder[0];
    expect(seedOrder).toBeLessThan(stopOrder);
    expect(stopOrder).toBeLessThan(nukeOrder);
  });

  it('fleet-rebuild fails when the anchor never commits the applied manifest', async () => {
    const { svc, runner, fleet } = anchorService();
    fleet.pending.mockResolvedValue({ ...(await fleet.pending()), inSync: false });
    vi.spyOn(svc as unknown as { waitFleetInSync: () => Promise<boolean> }, 'waitFleetInSync').mockResolvedValue(false);

    svc.start('fleet-rebuild');
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    expect(runner.emit.mock.calls.map((c) => c[1]).join('')).toContain('applied manifest');
  });

  it('a full rebuild after a cidr change withdraws the stale per-device atoms', async () => {
    const { svc, runner } = anchorService();

    svc.start('fleet-rebuild');
    await waitForFinalization(runner);

    const withdraw = runner.spawn.mock.calls.findIndex(
      (c) => c[1] === 'python' && (c[2] as string[]).join(' ') === '-m local.fleet withdraw-atoms',
    );
    const seed = runner.spawn.mock.calls.findIndex((c) => c[1] === 'bash');
    const init = runner.spawnPty.mock.calls.findIndex((c) => (c[2] as string[]).includes('init'));
    expect(withdraw).toBeGreaterThan(-1);
    expect(runner.spawn.mock.invocationCallOrder[seed]).toBeLessThan(runner.spawn.mock.invocationCallOrder[withdraw]);
    expect(runner.spawn.mock.invocationCallOrder[withdraw]).toBeLessThan(runner.spawnPty.mock.invocationCallOrder[init]);
  });

  it('aborts an unconfirmed full rebuild naming plan.reason and allowDataLoss, with no re-apply to confirm', async () => {
    const { svc, runner, rendered, fleet } = makeService();
    fleet.planesChangePending.mockReturnValue(false);
    rendered.refreshFleetYaml.mockResolvedValue('/repo/fleet.yml');
    spyPlan(svc);
    svc.start('fleet-apply');
    await waitForFinalization(runner);
    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    const lines: string[] = runner.emit.mock.calls.map((c) => c[1]);
    const refusal = lines.find((l) => l.includes('was not confirmed'));
    expect(refusal).toContain(FULL_REBUILD_PLAN.reason);
    expect(refusal).toContain('Apply ⚠ → Continue');
    expect(refusal).toContain('allowDataLoss: true');
    expect(lines.some((l) => l.includes('re-apply to confirm'))).toBe(false);
  });

  it('prints the full-rebuild reason instead of plan: no-op when the plan has no items', async () => {
    const { svc, runner, rendered, fleet } = makeService();
    fleet.planesChangePending.mockReturnValue(false);
    rendered.refreshFleetYaml.mockResolvedValue('/repo/fleet.yml');
    spyPlan(svc, { ...FULL_REBUILD_PLAN, reason: 'no applied manifest — full rebuild', items: [] });
    svc.start('fleet-apply');
    await waitForFinalization(runner);
    const lines: string[] = runner.emit.mock.calls.map((c) => c[1]);
    expect(lines.some((l) => l.includes('plan: full rebuild — no applied manifest — full rebuild'))).toBe(true);
    expect(lines.some((l) => l.includes('plan: no-op'))).toBe(false);
  });
});

describe('StackService fleet-planes-apply op — registration + dual-lane contention', () => {
  it('exposes a non-destructive fleet-planes-apply op in the fleet section (sections is internal)', () => {
    const { svc } = makeService();
    const op = svc.ops().find((o) => o.id === 'fleet-planes-apply');
    expect(op).toBeDefined();
    expect(op?.section).toBe('fleet');
    expect(op?.destructive).toBe(false);
    expect(op?.needsSudo).toBe(true);
    for (const pub of svc.ops()) {
      expect('sections' in pub).toBe(false);
      expect('orchestrated' in pub).toBe(false);
    }
  });

  it('publishes the server lane set for every op', () => {
    const { svc } = makeService();
    const lanesOf = (id: string) => [...(svc.ops().find((o) => o.id === id)?.lanes ?? [])].sort();
    for (const id of ['reinit', 'reset', 'purge', 'fleet-planes-apply']) expect(lanesOf(id)).toEqual(['fleet', 'stack']);
    expect(lanesOf('fleet-apply')).toEqual(['fleet']);
    expect(lanesOf('fleet-rebuild')).toEqual(['fleet']);
    expect(lanesOf('up')).toEqual(['stack']);
    for (const op of svc.ops()) expect(op.lanes).toContain(op.section);
  });

  it('is blocked by a running STACK-lane op (dual-lane: it contends on the stack lane too)', () => {
    const { svc } = makeService();
    svc.start('reconcile');
    expect(() => svc.start('fleet-planes-apply')).toThrow(ConflictException);
  });

  it('is blocked by a running FLEET-lane op', () => {
    const { svc } = makeService();
    svc.start('fleet-up');
    expect(() => svc.start('fleet-planes-apply')).toThrow(ConflictException);
  });

  it('while running, blocks BOTH a stack op and a fleet op (occupies both lanes)', () => {
    const { svc } = makeService();
    svc.start('fleet-planes-apply');
    expect(() => svc.start('reconcile')).toThrow(ConflictException);
    expect(() => svc.start('fleet-up')).toThrow(ConflictException);
  });
});

describe('StackService startRun — active-saga preflight 409', () => {
  it('409s (with the job count) when jobs are in flight and force is not set', async () => {
    const { svc, fleetReset } = makeService();
    fleetReset.countActiveSagaJobs.mockResolvedValue(3);
    await expect(svc.startRun('fleet-planes-apply')).rejects.toBeInstanceOf(ConflictException);
    await expect(svc.startRun('fleet-planes-apply')).rejects.toThrow(/3 in-flight/);
  });

  it('starts the run (does not 409) when force overrides the active-saga preflight', async () => {
    const { svc, fleetReset } = makeService();
    fleetReset.countActiveSagaJobs.mockResolvedValue(3);
    await expect(svc.startRun('fleet-planes-apply', { force: true })).resolves.toBeTruthy();
  });

  it('starts the run when there are zero in-flight jobs', async () => {
    const { svc, fleetReset } = makeService();
    fleetReset.countActiveSagaJobs.mockResolvedValue(0);
    const runId = await svc.startRun('fleet-planes-apply');
    expect(runId).toBeTruthy();
  });

  it('skips the async preflight count when no plane change is pending', async () => {
    const { svc, fleet, fleetReset } = makeService();
    fleet.planesChangePending.mockReturnValue(false);
    fleetReset.countActiveSagaJobs.mockResolvedValue(9);
    vi.spyOn(svc as unknown as { fleetPlanesApply: () => Promise<number> }, 'fleetPlanesApply').mockResolvedValue(0);
    const runId = await svc.startRun('fleet-planes-apply');
    expect(runId).toBeTruthy();
    expect(fleetReset.countActiveSagaJobs).not.toHaveBeenCalled();
  });
});

describe('StackService baremetal-uplink-prefix', () => {
  it('dispatches baremetal-uplink-prefix to UplinkPrefixService.configure and finalizes with its exit code', async () => {
    const { svc, runner, uplinkPrefix, createdRuns } = makeService();
    uplinkPrefix.configure.mockImplementation((_run, emit) => {
      emit('[uplink-prefix] hello\n');
      return Promise.resolve(3);
    });

    svc.start('baremetal-uplink-prefix');
    await waitForFinalization(runner);

    expect(uplinkPrefix.configure).toHaveBeenCalledTimes(1);
    expect(uplinkPrefix.configure.mock.calls[0][0]).toBe(createdRuns[0]);
    expect(runner.emit).toHaveBeenCalledWith(createdRuns[0], '[uplink-prefix] hello\n');
    expect(runner.finalize).toHaveBeenCalledWith(createdRuns[0], 3);
    expect(runner.spawn).not.toHaveBeenCalled();
  });
});

describe('StackService destructive-cycle ops — the applied snapshot', () => {
  useScratchState();

  const launchedApplies = async ({ svc, stackRestart }: ReturnType<typeof makeService>) => {
    svc.start('reinit');
    await vi.waitFor(() => expect(stackRestart.restartStackDetached).toHaveBeenCalled());
    return stackRestart.restartStackDetached.mock.calls[0][1].applies;
  };

  it('keeps a saved identity override pending at launch and clears it once the runner credits the reinit', async () => {
    const deps = makeService();
    writeSnapshot(APPLY_SATISFIES['datastore-reset'], {}, 'run-0');
    const saved = { 'identity.pg.user': '"other"' };
    deps.overlay.overlayEntries.mockReturnValue(saved);

    const applies = await launchedApplies(deps);
    expect(pendingClasses(saved, readSnapshot())).toContain('datastore-reset');
    writeSnapshot(applies?.classes ?? [], applies?.captured ?? {}, 'run-1');

    expect(pendingClasses(saved, readSnapshot())).not.toContain('datastore-reset');
  });

  it('leaves a pending slot move pending once the runner credits the reinit, since reinit comes back on the held slot', async () => {
    const deps = makeService();
    writeSnapshot(APPLY_SATISFIES['datastore-reset'], {}, 'run-0');
    const saved = { 'identity.pg.user': '"other"', 'stack.slot': '3' };
    deps.overlay.overlayEntries.mockReturnValue(saved);
    expect(pendingClasses(saved, readSnapshot())).toEqual(expect.arrayContaining(['datastore-reset', 'reslot']));

    const applies = await launchedApplies(deps);
    writeSnapshot(applies?.classes ?? [], applies?.captured ?? {}, 'run-1');

    expect(pendingClasses(saved, readSnapshot())).not.toContain('datastore-reset');
    expect(pendingClasses(saved, readSnapshot())).toContain('reslot');
  });
});

describe('StackService destructive-cycle ops — reinit / reset / purge', () => {
  it.each([
    ['reinit', 'stack-wipe-data'],
    ['reset', 'stack-reset'],
    ['purge', 'stack-purge'],
  ])('dispatches %s to the detached restart with wipe=%s', async (opId, wipe) => {
    const { svc, runner, stackRestart } = makeService();

    svc.start(opId);
    await vi.waitFor(() => expect(stackRestart.restartStackDetached).toHaveBeenCalled());

    expect(stackRestart.restartStackDetached.mock.calls[0][1]).toMatchObject({ wipe });
    expect(stackRestart.restartStackDetached.mock.calls[0][1].reason).toContain(opId);
    expect(runner.spawn).not.toHaveBeenCalled();
  });

  it('leaves a launched detached op running for the restart runner to finalize', async () => {
    const { svc, runner, stackRestart } = makeService();

    svc.start('reinit');
    await vi.waitFor(() => expect(stackRestart.restartStackDetached).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 10));

    expect(stackRestart.restartStackDetached).toHaveBeenCalledTimes(1);
    expect(runner.finalize).not.toHaveBeenCalled();
  });

  it("keeps a refused run failed — the caller's success finalize cannot override a settled run", () => {
    const runner = new RunnerService(NULL_RUN_SINK);
    const run = runner.create({ section: 'stack', opId: 'purge', label: 'purge' });

    runner.finalize(run, 1);
    runner.finalize(run, 0);

    expect(run.status).toBe('failed');
    expect(run.exitCode).toBe(1);
  });

  it.each(['reinit', 'reset', 'purge'])('registers %s as destructive, sudo-needing, dual-lane', (opId) => {
    const { svc } = makeService();
    const op = svc.ops().find((o) => o.id === opId);

    expect(op?.section).toBe('stack');
    expect(op?.group).toBe('destructive');
    expect(op?.destructive).toBe(true);
    expect(op?.needsSudo).toBe(true);
    expect(op?.task).toContain('stack-up');
  });

  it.each(['reinit', 'reset', 'purge'])('%s contends on the fleet lane as well as the stack lane', (opId) => {
    const { svc } = makeService();
    svc.start('fleet-up');
    expect(() => svc.start(opId)).toThrow(ConflictException);
  });

  it.each(['reinit', 'reset', 'purge'])('while %s runs, both a stack op and a fleet op are refused', (opId) => {
    const { svc } = makeService();
    svc.start(opId);
    expect(() => svc.start('reconcile')).toThrow(ConflictException);
    expect(() => svc.start('fleet-up')).toThrow(ConflictException);
  });

  it('creates the run in the stack section so boot-time orphan killing spares the child', async () => {
    const { svc, createdRuns, stackRestart } = makeService();

    svc.start('reset');
    await vi.waitFor(() => expect(stackRestart.restartStackDetached).toHaveBeenCalled());

    expect(createdRuns[0].section).toBe('stack');
  });

  it.each(['reinit', 'reset', 'purge'])(
    'hands the runner the datastore reset %s performs, from the overlay it started with, and records nothing at launch',
    async (opId) => {
      const { svc, overlay, stackRestart } = makeService();
      const before = { 'identity.pg.user': '"other"' };
      overlay.overlayEntries.mockReturnValueOnce(before);

      svc.start(opId);
      await vi.waitFor(() => expect(stackRestart.restartStackDetached).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, 10));

      expect(stackRestart.restartStackDetached.mock.calls[0][1].applies).toEqual({
        classes: APPLY_SATISFIES['datastore-reset'],
        captured: before,
      });
      expect(overlay.recordApplied).not.toHaveBeenCalled();
    },
  );

  it('records nothing when the detached restart refuses to launch', async () => {
    const { svc, overlay, stackRestart } = makeService();
    stackRestart.restartStackDetached.mockImplementation(async (run: RunState) => {
      run.status = 'failed';
    });

    svc.start('reinit');
    await vi.waitFor(() => expect(stackRestart.restartStackDetached).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 10));

    expect(overlay.recordApplied).not.toHaveBeenCalled();
  });

  it('names what each op destroys, and purge names the sibling refusal', () => {
    const { svc } = makeService();
    const by = (id: string) => svc.ops().find((o) => o.id === id)?.description ?? '';

    expect(by('reinit')).toMatch(/KEEPS fleet disk overlays/);
    expect(by('reset')).toMatch(/overlays, NVRAM/);
    expect(by('purge')).toMatch(/REFUSES while another checkout's stack is live/);
    expect(by('purge')).toMatch(/task local:purge/);
  });

  it('points the nuke dead end at Reinit instead of a terminal task up', async () => {
    const { svc, runner, pc } = makeService();
    pc.listAll.mockResolvedValue([{ name: 'postgres', status: 'Running' }]);

    svc.start('nuke');
    await waitForFinalization(runner);

    const log = runner.emit.mock.calls.map((c) => String(c[1])).join('');
    expect(log).toMatch(/Run Reinit/);
    expect(log).not.toMatch(/task up/);
    expect(log).not.toMatch(/devenv up/);
  });
});

describe('StackService startRun — needsSudo preflight gate', () => {
  it('fails the run with the preflight reason and spawns nothing for a needsSudo op', async () => {
    const { svc, runner, sudo } = makeService();
    sudo.preflight.mockResolvedValue({ ok: false, reason: 'the drop-in is stale — run `task sudo:setup`' });

    await expect(svc.startRun('fleet-up')).rejects.toBeInstanceOf(ServiceUnavailableException);

    expect(runner.create).toHaveBeenCalledTimes(1);
    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    expect(runner.spawn).not.toHaveBeenCalled();
    expect(runner.spawnPty).not.toHaveBeenCalled();
    const log = runner.emit.mock.calls.map((c) => String(c[1])).join('');
    expect(log).toMatch(/\[preflight\] the drop-in is stale/);
    expect(log).toMatch(/task sudo:setup/);
  });

  it('never probes sudo for an op that does not need root', async () => {
    const { svc, sudo } = makeService();

    await svc.startRun('reconcile');

    expect(sudo.preflight).not.toHaveBeenCalled();
  });

  it('proceeds normally when the preflight passes', async () => {
    const { svc, runner, sudo } = makeService();

    await svc.startRun('fleet-status');
    await waitForFinalization(runner);

    expect(sudo.preflight).not.toHaveBeenCalled();
    expect(runner.finalize.mock.calls[0][1]).toBe(0);
  });

  it('gates every needsSudo op in the catalog, and only those', async () => {
    const { svc, sudo } = makeService();
    const needsSudo = svc.ops().filter((o) => o.needsSudo);
    sudo.preflight.mockResolvedValue({ ok: false, reason: 'no sudo' });

    for (const op of needsSudo) await svc.startRun(op.id, { confirmDestructive: true }).catch(() => undefined);

    expect(sudo.preflight).toHaveBeenCalledTimes(needsSudo.length);
    expect(needsSudo.length).toBeGreaterThan(0);
  });
});

describe('StackService fleet-planes-apply orchestration — §6.1 sequence', () => {
  it('no-ops (exit 0, no swap) when no plane change is pending', async () => {
    const { svc, runner, rendered, fleet } = makeService();
    fleet.planesChangePending.mockReturnValue(false);
    svc.start('fleet-planes-apply');
    await waitForFinalization(runner);
    expect(runner.finalize.mock.calls[0][1]).toBe(0);
    expect(rendered.applyOverlay).not.toHaveBeenCalled();
  });

  it('no-ops (exit 0) when no plane change is pending, even with active saga jobs', async () => {
    const { svc, runner, rendered, fleet, fleetReset } = makeService();
    fleet.planesChangePending.mockReturnValue(false);
    fleetReset.countActiveSagaJobs.mockResolvedValue(3);
    svc.start('fleet-planes-apply');
    await waitForFinalization(runner);
    expect(runner.finalize.mock.calls[0][1]).toBe(0);
    expect(fleetReset.countActiveSagaJobs).not.toHaveBeenCalled();
    expect(rendered.applyOverlay).not.toHaveBeenCalled();
  });

  it('blocks the run (exit 1, no swap) when jobs are active and not forced', async () => {
    const { svc, runner, rendered, fleetReset } = makeService();
    fleetReset.countActiveSagaJobs.mockResolvedValue(2);
    svc.start('fleet-planes-apply', false, false);
    await waitForFinalization(runner);
    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    expect(rendered.applyOverlay).not.toHaveBeenCalled();
  });

  it('runs the full flip when forced, in §6.1 order: stop → refresh → swap → gate', async () => {
    const { svc, runner, pc, rendered, fleet, fleetReset } = makeService();
    commitAfterAnchor(fleet);
    fleetReset.countActiveSagaJobs.mockResolvedValue(5);
    rendered.refreshFleetYaml.mockResolvedValue('/repo/fleet.yaml');
    pc.listAll.mockResolvedValue(READY_ALL);
    vi.spyOn(svc as unknown as { startFleetProcess: () => Promise<number> }, 'startFleetProcess').mockResolvedValue(0);
    svc.start('fleet-planes-apply', false, true);
    await waitForFinalization(runner);
    expect(pc.stopAndWait).toHaveBeenCalledWith('fleet');
    expect(rendered.refreshFleetYaml).toHaveBeenCalled();
    expect(rendered.applyOverlay).toHaveBeenCalled();
    expect(runner.finalize.mock.calls[0][1]).toBe(0);
  });

  it('aborts (exit 1, no swap) when the staged fleet.yml cannot be refreshed', async () => {
    const { svc, runner, rendered } = makeService();
    rendered.refreshFleetYaml.mockResolvedValue(null);
    svc.start('fleet-planes-apply');
    await waitForFinalization(runner);
    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    expect(rendered.applyOverlay).not.toHaveBeenCalled();
  });

  it('stops hub-api and spoke before starting either, so the pair never straddles two plane sets', async () => {
    const { svc, runner, pc, rendered, fleet } = makeService();
    commitAfterAnchor(fleet);
    rendered.refreshFleetYaml.mockResolvedValue('/repo/fleet.yaml');
    pc.listAll.mockResolvedValue(READY_ALL);
    vi.spyOn(svc as unknown as { startFleetProcess: () => Promise<number> }, 'startFleetProcess').mockResolvedValue(0);

    svc.start('fleet-planes-apply');
    await waitForFinalization(runner);

    const lastStop = Math.max(
      ...pc.stopAndWait.mock.calls
        .map((c, i) => ({ name: c[0], order: pc.stopAndWait.mock.invocationCallOrder[i] }))
        .filter((c) => c.name === 'hub-api' || c.name === 'spoke')
        .map((c) => c.order),
    );
    const firstStart = Math.min(
      ...pc.restartAndWait.mock.calls
        .map((c, i) => ({ name: c[0], order: pc.restartAndWait.mock.invocationCallOrder[i] }))
        .filter((c) => c.name === 'hub-api' || c.name === 'spoke')
        .map((c) => c.order),
    );
    expect(pc.stopAndWait).toHaveBeenCalledWith('hub-api', undefined, { absentIsStopped: false });
    expect(pc.stopAndWait).toHaveBeenCalledWith('spoke', undefined, { absentIsStopped: false });
    expect(lastStop).toBeLessThan(firstStart);
  });

  it('aborts the flip with recovery guidance when a restarted process never reaches dep-ready', async () => {
    const { svc, runner, pc, rendered } = makeService();
    rendered.refreshFleetYaml.mockResolvedValue('/repo/fleet.yaml');
    pc.waitUntilDepReady.mockImplementation((name: string) => Promise.resolve(name !== 'hub-api'));

    svc.start('fleet-planes-apply');
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    expect(pc.restartAndWait).toHaveBeenCalledWith('hub-api');
    const log = runner.emit.mock.calls.map((c) => String(c[1])).join('');
    expect(log).toMatch(/hub-api did not reach Ready after restart/);
    expect(log).toMatch(/run Reconcile/);
  });

  it('aborts the flip when the restart itself fails, before the dep-ready wait', async () => {
    const { svc, runner, pc, rendered } = makeService();
    rendered.refreshFleetYaml.mockResolvedValue('/repo/fleet.yaml');
    pc.restartAndWait.mockImplementation((name: string) => Promise.resolve(name !== 'hub-api'));

    svc.start('fleet-planes-apply');
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    expect(pc.waitUntilDepReady).not.toHaveBeenCalledWith('hub-api');
    expect(runner.emit.mock.calls.map((c) => String(c[1])).join('')).toMatch(/hub-api could not be restarted/);
  });

  it('aborts the flip (exit 1) when hub-api will not stop', async () => {
    const { svc, runner, pc, rendered } = makeService();
    rendered.refreshFleetYaml.mockResolvedValue('/repo/fleet.yaml');
    pc.stopAndWait.mockImplementation((name: string) => Promise.resolve(name !== 'hub-api'));

    svc.start('fleet-planes-apply');
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    expect(pc.stopAndWait).toHaveBeenCalledWith('hub-api', undefined, { absentIsStopped: false });
    expect(pc.restartAndWait).not.toHaveBeenCalled();
    expect(runner.emit.mock.calls.map((c) => String(c[1])).join('')).toMatch(/hub-api did not stop in time/);
  });

  it('fails (exit 1) when the post-swap health gate times out (spoke/hub-api never Ready)', async () => {
    vi.useFakeTimers();
    try {
      const { svc, runner, pc, rendered } = makeService();
      rendered.refreshFleetYaml.mockResolvedValue('/repo/fleet.yaml');
      pc.listAll.mockResolvedValue([
        { name: 'spoke', status: 'Running', is_ready: 'Not Ready' },
        { name: 'hub-api', status: 'Pending', is_ready: 'Not Ready' },
      ]);
      svc.start('fleet-planes-apply');
      await vi.advanceTimersByTimeAsync(121_000);
      await waitForFinalization(runner);
      expect(rendered.applyOverlay).toHaveBeenCalled();
      expect(runner.finalize.mock.calls[0][1]).toBe(1);
      expect(runner.emit).toHaveBeenCalledWith(
        expect.anything(),
        expect.stringContaining('hub-api: Pending / Not Ready'),
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('StackService fleet-planes-apply — W2 forced render threaded end-to-end', () => {
  it('force-renders with refresh-eval-cache and threads that single path to refreshFleetYaml/applyOverlay', async () => {
    const { svc, runner, pc, overlay, rendered, fleet } = makeService();
    commitAfterAnchor(fleet);
    overlay.planes.mockReturnValue(VM_ONLY);
    rendered.buildRenderedConfig.mockResolvedValue('/nix/store/forced-cfg.yaml');
    rendered.refreshFleetYaml.mockResolvedValue('/state/fleet.yaml');
    pc.listAll.mockResolvedValue(READY_ALL);
    vi.spyOn(svc as unknown as { startFleetProcess: () => Promise<number> }, 'startFleetProcess').mockResolvedValue(0);

    svc.start('fleet-planes-apply');
    await waitForFinalization(runner);

    expect(rendered.buildRenderedConfig).toHaveBeenCalledWith({ refreshEvalCache: true });
    expect(rendered.refreshFleetYaml).toHaveBeenCalledWith('/nix/store/forced-cfg.yaml');
    expect(rendered.applyOverlay).toHaveBeenCalledWith('/nix/store/forced-cfg.yaml', {
      kind: 'processes',
      names: ['spoke', 'hub-api', 'fleet'],
    });
  });

  it('aborts pre-mutation (exit 1, no swap) when the forced render fails', async () => {
    const { svc, runner, rendered, fleet } = makeService();
    fleet.planesChangePending.mockReturnValue(true);
    rendered.buildRenderedConfig.mockRejectedValue(new Error('nix eval failed'));

    svc.start('fleet-planes-apply');
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    expect(rendered.applyOverlay).not.toHaveBeenCalled();
    expect(rendered.refreshFleetYaml).not.toHaveBeenCalled();
  });
});

describe('StackService fleet-planes-apply — W4 bm preflight ordering', () => {
  it('flips into the bare-metal plane through cap, bake and the pair restart', async () => {
    const { svc, runner, pc, overlay, rendered, fleet } = makeService();
    commitAfterAnchor(fleet);
    overlay.planes.mockReturnValue(BM_ONLY);
    rendered.refreshFleetYaml.mockResolvedValue('/state/fleet.yaml');
    pc.listAll.mockResolvedValue(READY_ALL);
    vi.spyOn(svc as unknown as { startFleetProcess: () => Promise<number> }, 'startFleetProcess').mockResolvedValue(0);

    svc.start('fleet-planes-apply');
    await waitForFinalization(runner);

    const capCall = runner.spawn.mock.calls.find((c) => c[2]?.[0] === 'scripts/tasks/bm-cap-ensure.sh');
    const bakeCall = runner.spawnPty.mock.calls.find((c) => c[2]?.includes('local.ipxe_build'));
    expect(capCall).toBeDefined();
    expect(bakeCall).toBeDefined();
    expect(bakeCall?.[2]).toEqual(['-m', 'local.ipxe_build', '--chain-base-url', 'http://10.0.0.5:8000', '--stage']);
    const capOrder = runner.spawn.mock.calls.indexOf(capCall!);
    const capInvoke = runner.spawn.mock.invocationCallOrder[capOrder];
    const stopInvoke = Math.min(...pc.stopAndWait.mock.invocationCallOrder);
    expect(capInvoke).toBeLessThan(stopInvoke);
  });

  it('skips cap and bake when the bare-metal plane turns off', async () => {
    const { svc, runner, pc, overlay, rendered, fleet } = makeService();
    commitAfterAnchor(fleet);
    overlay.planes.mockReturnValue(VM_ONLY);
    rendered.refreshFleetYaml.mockResolvedValue('/state/fleet.yaml');
    pc.listAll.mockResolvedValue(READY_ALL);
    vi.spyOn(svc as unknown as { startFleetProcess: () => Promise<number> }, 'startFleetProcess').mockResolvedValue(0);

    svc.start('fleet-planes-apply');
    await waitForFinalization(runner);

    expect(runner.spawn.mock.calls.some((c) => c[2]?.[0] === 'scripts/tasks/bm-cap-ensure.sh')).toBe(false);
    expect(runner.spawnPty.mock.calls.some((c) => c[2]?.includes('local.ipxe_build'))).toBe(false);
    expect(overlay.bmUplink).not.toHaveBeenCalled();
  });

  it('aborts pre-mutation when cap-ensure fails (with the sudo:setup hint, no stop, no swap)', async () => {
    const { svc, runner, pc, overlay, rendered, fleet } = makeService();
    fleet.planesChangePending.mockReturnValue(true);
    overlay.planes.mockReturnValue(BM_ONLY);
    runner.spawn.mockImplementation((_run: RunState, _cmd: string, args: string[]) =>
      Promise.resolve(args[0] === 'scripts/tasks/bm-cap-ensure.sh' ? 3 : 0),
    );

    svc.start('fleet-planes-apply');
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(3);
    expect(pc.stopAndWait).not.toHaveBeenCalled();
    expect(rendered.applyOverlay).not.toHaveBeenCalled();
  });

  it('aborts pre-mutation when the bm uplink is unresolved (no NIC/IPv4)', async () => {
    const { svc, runner, pc, overlay, rendered, fleet } = makeService();
    fleet.planesChangePending.mockReturnValue(true);
    overlay.planes.mockReturnValue(BM_ONLY);
    overlay.bmUplink.mockReturnValue(null);

    svc.start('fleet-planes-apply');
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    expect(runner.spawnPty.mock.calls.some((c) => c[2]?.includes('local.ipxe_build'))).toBe(false);
    expect(pc.stopAndWait).not.toHaveBeenCalled();
    expect(rendered.applyOverlay).not.toHaveBeenCalled();
  });
});

describe('StackService fleet-planes-apply — W3 drift guard', () => {
  it('aborts (exit 1) naming the offenders and stops before applyOverlay when the stack has drifted', async () => {
    const { svc, runner, pc, swapDiffSet, overlay, rendered, fleet } = makeService();
    fleet.planesChangePending.mockReturnValue(true);
    overlay.planes.mockReturnValue(VM_ONLY);
    swapDiffSet.mockResolvedValue(['spoke', 'hub-api', 'fleet', 'nginx', 'lab']);

    svc.start('fleet-planes-apply');
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    expect(pc.stopAndWait).not.toHaveBeenCalled();
    expect(rendered.applyOverlay).not.toHaveBeenCalled();
    const log = runner.emit.mock.calls.map((c) => c[1]).join('');
    expect(log).toContain('nginx');
    expect(log).toContain('lab');
    expect(log).toMatch(/drifted/);
  });

  it('force does NOT bypass the drift guard (force overrides only the active-saga preflight)', async () => {
    const { svc, runner, pc, swapDiffSet, overlay, rendered, fleet } = makeService();
    fleet.planesChangePending.mockReturnValue(true);
    overlay.planes.mockReturnValue(VM_ONLY);
    swapDiffSet.mockResolvedValue(['spoke', 'hub-api', 'fleet', 'nginx']);
    rendered.refreshFleetYaml.mockResolvedValue('/state/fleet.yaml');
    pc.listAll.mockResolvedValue(READY_ALL);
    vi.spyOn(svc as unknown as { startFleetProcess: () => Promise<number> }, 'startFleetProcess').mockResolvedValue(0);

    svc.start('fleet-planes-apply', false, true);
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    expect(rendered.applyOverlay).not.toHaveBeenCalled();
    expect(pc.stopAndWait).not.toHaveBeenCalled();
    const log = runner.emit.mock.calls.map((c) => c[1]).join('');
    expect(log).toMatch(/drifted/);
  });

  it('aborts (exit 1, no swap) when swapDiffSet throws — drift unknown, fail-closed', async () => {
    const { svc, runner, swapDiffSet, overlay, rendered, fleet } = makeService();
    commitAfterAnchor(fleet);
    overlay.planes.mockReturnValue(VM_ONLY);
    swapDiffSet.mockRejectedValue(new Error('pc unreachable'));

    svc.start('fleet-planes-apply');
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    expect(rendered.applyOverlay).not.toHaveBeenCalled();
    const log = runner.emit.mock.calls.map((c) => c[1]).join('');
    expect(log).toMatch(/aborting/);
  });
});

describe('StackService fleet-planes-apply — W7 phase journal', () => {
  const stateDirs: string[] = [];
  afterEach(() => {
    delete process.env.DEVENV_STATE;
    vi.unstubAllEnvs();
  });

  const withState = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'lab-journal-'));
    stateDirs.push(dir);
    process.env.DEVENV_STATE = dir;
    return dir;
  };

  const journalLines = (dir: string): { phase: string }[] => {
    const p = join(dir, 'baremetal', 'apply-journal.json');
    if (!existsSync(p)) return [];
    return readFileSync(p, 'utf8')
      .split('\n')
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l));
  };

  it("writes a phase journal (mkdir'd) through a full bm flip ending in done", async () => {
    const dir = withState();
    const { svc, runner, pc, overlay, rendered, fleet } = makeService();
    commitAfterAnchor(fleet);
    overlay.planes.mockReturnValue(BM_ONLY);
    rendered.refreshFleetYaml.mockResolvedValue('/state/fleet.yaml');
    pc.listAll.mockResolvedValue(READY_ALL);
    vi.spyOn(svc as unknown as { startFleetProcess: () => Promise<number> }, 'startFleetProcess').mockResolvedValue(0);

    svc.start('fleet-planes-apply');
    await waitForFinalization(runner);

    const phases = journalLines(dir).map((r) => r.phase);
    expect(phases).toContain('guard');
    expect(phases).toContain('cap');
    expect(phases).toContain('bake');
    expect(phases).toContain('swap');
    expect(phases[phases.length - 1]).toBe('done');
  });

  it('journals the bm→vm direction too (guard … done, no cap/bake)', async () => {
    const dir = withState();
    const { svc, runner, pc, overlay, rendered, fleet } = makeService();
    commitAfterAnchor(fleet);
    overlay.planes.mockReturnValue(VM_ONLY);
    rendered.refreshFleetYaml.mockResolvedValue('/state/fleet.yaml');
    pc.listAll.mockResolvedValue(READY_ALL);
    vi.spyOn(svc as unknown as { startFleetProcess: () => Promise<number> }, 'startFleetProcess').mockResolvedValue(0);

    svc.start('fleet-planes-apply');
    await waitForFinalization(runner);

    const phases = journalLines(dir).map((r) => r.phase);
    expect(phases).toContain('guard');
    expect(phases).not.toContain('cap');
    expect(phases).not.toContain('bake');
    expect(phases[phases.length - 1]).toBe('done');
  });

  it('journals a terminal failed on an aborting flip', async () => {
    const dir = withState();
    const { svc, runner, overlay, rendered, fleet } = makeService();
    fleet.planesChangePending.mockReturnValue(true);
    overlay.planes.mockReturnValue(VM_ONLY);
    rendered.refreshFleetYaml.mockResolvedValue(null);

    svc.start('fleet-planes-apply');
    await waitForFinalization(runner);

    const phases = journalLines(dir).map((r) => r.phase);
    expect(phases[phases.length - 1]).toBe('failed');
  });

  it('does NOT journal the no-op P3-gate path (post-success re-Apply)', async () => {
    const dir = withState();
    const { svc, runner, fleet } = makeService();
    fleet.planesChangePending.mockReturnValue(false);

    svc.start('fleet-planes-apply');
    await waitForFinalization(runner);

    expect(journalLines(dir)).toHaveLength(0);
  });
});

describe('StackService onApplicationBootstrap — W7 boot hook', () => {
  afterEach(() => {
    delete process.env.DEVENV_STATE;
  });

  const seedJournal = (record: object): void => {
    const dir = mkdtempSync(join(tmpdir(), 'lab-boot-'));
    process.env.DEVENV_STATE = dir;
    mkdirSync(join(dir, 'baremetal'), { recursive: true });
    writeFileSync(join(dir, 'baremetal', 'apply-journal.json'), JSON.stringify(record) + '\n');
  };

  it('surfaces an unfinished trailing journal entry as a synthetic failed run', () => {
    seedJournal({ runId: 'r1', opId: 'fleet-planes-apply', phase: 'seed', ts: 1 });

    const { svc, runner } = makeService();
    svc.onApplicationBootstrap();

    expect(runner.create.mock.calls.some((c) => c[0].opId === 'fleet-planes-apply')).toBe(true);
    expect(runner.finalize.mock.calls.some((c) => c[1] === 1)).toBe(true);
    const log = runner.emit.mock.calls.map((c) => c[1]).join('');
    expect(log).toMatch(/restarted mid-flip at phase seed/);
  });

  it('does not surface a clean (terminal) journal on boot', () => {
    seedJournal({ runId: 'r1', opId: 'fleet-planes-apply', phase: 'done', ts: 1 });

    const { svc, runner } = makeService();
    svc.onApplicationBootstrap();

    expect(runner.create.mock.calls.some((c) => c[0].opId === 'fleet-planes-apply')).toBe(false);
  });
});

describe('StackService fleet-planes-apply — D1.2 deterministic stop-fleet', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('aborts pre-mutation (exit 1, no refresh/swap) when the fleet never reaches a terminal state', async () => {
    const { svc, runner, pc, overlay, rendered, fleet } = makeService();
    fleet.planesChangePending.mockReturnValue(true);
    overlay.planes.mockReturnValue(VM_ONLY);
    pc.stopAndWait.mockResolvedValue(false);

    svc.start('fleet-planes-apply');
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    expect(rendered.refreshFleetYaml).not.toHaveBeenCalled();
    expect(rendered.applyOverlay).not.toHaveBeenCalled();
  });

  it('runs the explicit prior-planes engine down on the fleet file of the lab, not the staged one', async () => {
    vi.stubEnv('LOCAL_FLEET_PATH', '/state/prior-fleet.yaml');
    const { svc, runner, pc, overlay, rendered, fleet } = makeService();
    commitAfterAnchor(fleet);
    overlay.planes.mockReturnValue(VM_ONLY);
    rendered.refreshFleetYaml.mockResolvedValue('/state/fleet.yaml');
    pc.listAll.mockResolvedValue(READY_ALL);
    vi.spyOn(svc as unknown as { startFleetProcess: () => Promise<number> }, 'startFleetProcess').mockResolvedValue(0);
    let downExtraEnv: Record<string, string> | undefined;
    runner.spawn.mockImplementation((_run: RunState, _cmd: string, args: string[], extra?: Record<string, string>) => {
      if (Array.isArray(args) && args.includes('local.fleet') && args.includes('down')) {
        downExtraEnv = { ...(extra ?? {}) };
      }
      return Promise.resolve(0);
    });

    svc.start('fleet-planes-apply');
    await waitForFinalization(runner);

    expect(downExtraEnv).toBeDefined();
    expect(downExtraEnv?.LOCAL_FLEET_PATH).toBe('/state/prior-fleet.yaml');
  });

  it('aborts (exit 1, no swap) when the explicit engine down fails', async () => {
    const { svc, runner, overlay, rendered, fleet } = makeService();
    fleet.planesChangePending.mockReturnValue(true);
    overlay.planes.mockReturnValue(VM_ONLY);
    runner.spawn.mockImplementation((_run: RunState, _cmd: string, args: string[]) =>
      Promise.resolve(Array.isArray(args) && args.includes('local.fleet') && args.includes('down') ? 4 : 0),
    );

    svc.start('fleet-planes-apply');
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(4);
    expect(rendered.applyOverlay).not.toHaveBeenCalled();
  });
});

describe('StackService fleet-planes-apply — D1.4 F3 pre-anchor re-assert', () => {
  const stateDirs: string[] = [];
  afterEach(() => {
    delete process.env.DEVENV_STATE;
  });

  const stagedFile = (yaml: string): string => {
    const dir = mkdtempSync(join(tmpdir(), 'lab-f3-'));
    stateDirs.push(dir);
    const stagedPath = join(dir, 'fleet.yaml');
    writeFileSync(stagedPath, yaml);
    return stagedPath;
  };

  const flipWithStaged = async (stagedPath: string, desired: FleetPlanes) => {
    const { svc, runner, pc, overlay, rendered, fleet } = makeService();
    commitAfterAnchor(fleet);
    overlay.planes.mockReturnValue(desired);
    rendered.refreshFleetYaml.mockResolvedValue(stagedPath);
    pc.listAll.mockResolvedValue(READY_ALL);
    vi.spyOn(svc as unknown as { startFleetProcess: () => Promise<number> }, 'startFleetProcess').mockResolvedValue(0);

    svc.start('fleet-planes-apply', false, true);
    await waitForFinalization(runner);
    return { rendered, log: runner.emit.mock.calls.map((c) => c[1]).join('') };
  };

  it('re-stages from the rendered config when the staged file lacks a desired plane', async () => {
    const { rendered, log } = await flipWithStaged(stagedFile('nodes:\n  - name: cpu-1\n'), BOTH);

    expect(rendered.refreshFleetYaml.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(log).toMatch(/clobbered mid-flip/);
  });

  it('re-stages when the staged file still carries a plane that should be off', async () => {
    const both = 'nodes:\n  - name: cpu-1\nbaremetal:\n  nodes:\n    - name: metal-1\n';
    const { rendered, log } = await flipWithStaged(stagedFile(both), BM_ONLY);

    expect(rendered.refreshFleetYaml.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(log).toMatch(/clobbered mid-flip/);
  });

  it('leaves a staged file alone when its rosters match the desired planes', async () => {
    const both = 'nodes:\n  - name: cpu-1\nbaremetal:\n  nodes:\n    - name: metal-1\n';
    const { rendered, log } = await flipWithStaged(stagedFile(both), BOTH);

    expect(rendered.refreshFleetYaml).toHaveBeenCalledTimes(1);
    expect(log).not.toMatch(/clobbered mid-flip/);
  });
});

describe('StackService fleet-planes-apply — D1.5 post-anchor post-condition', () => {
  it('fails loudly (exit 1) when the anchor never commits the applied manifest (still pending)', async () => {
    vi.useFakeTimers();
    try {
      const { svc, runner, pc, overlay, rendered, fleet } = makeService();
      fleet.planesChangePending.mockReturnValue(true);
      overlay.planes.mockReturnValue(VM_ONLY);
      rendered.refreshFleetYaml.mockResolvedValue('/state/fleet.yaml');
      pc.listAll.mockResolvedValue(READY_ALL);
      vi.spyOn(svc as unknown as { startFleetProcess: () => Promise<number> }, 'startFleetProcess').mockResolvedValue(
        0,
      );

      svc.start('fleet-planes-apply');
      await vi.advanceTimersByTimeAsync(241_000);
      await waitForFinalization(runner);

      expect(rendered.applyOverlay).toHaveBeenCalled();
      expect(runner.finalize.mock.calls[0][1]).toBe(1);
      const log = runner.emit.mock.calls.map((c) => c[1]).join('');
      expect(log).toMatch(/did not commit the applied manifest/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('succeeds (exit 0) when the anchor commits the applied manifest within the bound', async () => {
    const { svc, runner, pc, overlay, rendered, fleet } = makeService();
    commitAfterAnchor(fleet);
    overlay.planes.mockReturnValue(VM_ONLY);
    rendered.refreshFleetYaml.mockResolvedValue('/state/fleet.yaml');
    pc.listAll.mockResolvedValue(READY_ALL);
    vi.spyOn(svc as unknown as { startFleetProcess: () => Promise<number> }, 'startFleetProcess').mockResolvedValue(0);

    svc.start('fleet-planes-apply');
    await waitForFinalization(runner);

    expect(rendered.applyOverlay).toHaveBeenCalled();
    expect(runner.finalize.mock.calls[0][1]).toBe(0);
    const log = runner.emit.mock.calls.map((c) => c[1]).join('');
    expect(log).toMatch(/flip complete — vm=true baremetal=false/);
  });
});

describe('StackService overlay applies — the run is stamped as expecting a restart first', () => {
  it('stamps fleet-planes-apply and zone-seed runs as expecting a restart before the overlay apply', async () => {
    const planes = makeService();
    commitAfterAnchor(planes.fleet);
    planes.rendered.refreshFleetYaml.mockResolvedValue('/repo/fleet.yaml');
    planes.pc.listAll.mockResolvedValue(READY_ALL);
    planes.fleetStatus.readProgress.mockReturnValue(progress());
    const zone = makeService();
    zone.pc.listAll.mockResolvedValue([
      { name: 'hub-api', status: 'Running', is_ready: 'Ready' },
      { name: 'redis', status: 'Running' },
      { name: 'postgres', status: 'Running' },
      { name: 'spoke', status: 'Running', is_ready: 'Ready' },
    ]);

    planes.svc.start('fleet-planes-apply');
    zone.svc.start('zone-seed');
    await waitForFinalization(planes.runner);
    await waitForFinalization(zone.runner);

    for (const { runner, rendered, createdRuns } of [planes, zone]) {
      expect(runner.expectRestart).toHaveBeenCalledWith(createdRuns[0]);
      expect(rendered.applyOverlay).toHaveBeenCalledTimes(1);
      expect(runner.expectRestart.mock.invocationCallOrder[0]).toBeLessThan(
        rendered.applyOverlay.mock.invocationCallOrder[0],
      );
    }
  });
});

describe('StackService.zoneSeed — the order is the whole point', () => {
  const tasksRun = (runner: { spawn: { mock: { calls: unknown[][] } } }) =>
    runner.spawn.mock.calls.filter((c) => c[1] === 'devenv').map((c) => (c[2] as string[])[2]);
  const devenvArgs = (runner: { spawn: { mock: { calls: unknown[][] } } }) =>
    runner.spawn.mock.calls.filter((c) => c[1] === 'devenv').map((c) => c[2] as string[]);
  const UP = [
    { name: 'hub-api', status: 'Running', is_ready: 'Ready' },
    { name: 'redis', status: 'Running' },
    { name: 'postgres', status: 'Running' },
    { name: 'spoke', status: 'Running', is_ready: 'Ready' },
  ];
  const makeZoneService = () => {
    const ctx = makeService();
    ctx.pc.listAll.mockResolvedValue(UP);
    return ctx;
  };

  it('runs the three seed tasks in the order a rename needs', async () => {
    const { svc, runner } = makeZoneService();

    svc.start('zone-seed');
    await waitForFinalization(runner);

    expect(tasksRun(runner)).toEqual(['sim:seed', 'redis-acl:seed', 'zone-crypto:mint-tokens']);
    expect(runner.finalize.mock.calls[0][1]).toBe(0);
  });

  it('runs devenv from the devenv root, not the engine root the runner defaults to', async () => {
    const { svc, runner } = makeZoneService();

    svc.start('zone-seed');
    await waitForFinalization(runner);

    const call = runner.spawn.mock.calls.find((c) => c[1] === 'devenv');
    expect((call?.[4] as { cwd?: string }).cwd).toBeTruthy();
  });

  it('stops at the first failure rather than running a task against a zone that is not there', async () => {
    const { svc, runner } = makeZoneService();
    runner.spawn.mockImplementation((_r, _cmd, args: string[]) =>
      Promise.resolve(args[2] === 'redis-acl:seed' ? 1 : 0),
    );

    svc.start('zone-seed');
    await waitForFinalization(runner);

    expect(tasksRun(runner)).toEqual(['sim:seed', 'redis-acl:seed']);
    expect(runner.finalize.mock.calls[0][1]).toBe(1);
  });

  it('records the zone-seed class only on success, from the overlay it started with', async () => {
    const { svc, runner, overlay, createdRuns } = makeZoneService();
    const before = { 'fleet.zones.edge': '1' };
    overlay.overlayEntries.mockReturnValueOnce(before);

    svc.start('zone-seed');
    await waitForFinalization(runner);

    expect(overlay.recordApplied).toHaveBeenCalledWith(APPLY_SATISFIES['zone-seed'], createdRuns[0].runId, before);
    expect(APPLY_SATISFIES['zone-seed']).not.toContain('zone-roster');
  });

  it('records nothing when a task failed', async () => {
    const { svc, runner, overlay } = makeZoneService();
    runner.spawn.mockResolvedValue(1);

    svc.start('zone-seed');
    await waitForFinalization(runner);

    expect(overlay.recordApplied).not.toHaveBeenCalled();
  });

  it('restarts the bridges itself, so the operator is not left holding the last step', async () => {
    const { svc, runner, redeploy, rendered } = makeZoneService();

    svc.start('zone-seed');
    await waitForFinalization(runner);

    expect(rendered.applyOverlay).toHaveBeenCalled();
    expect(redeploy.restartInOrder).toHaveBeenCalledWith(expect.anything(), 'zone-seed', ['spoke']);
  });

  it('restarts the bridges as the scenario run that started the seed under its stack lease', async () => {
    const scenarios = new ScenarioLeaseService();
    scenarios.acquire({ kind: 'stack', scenarioRunId: 'sr1', label: 'netris-agent-upgrade', nodeIndex: null });
    const ctx = makeService({ gate: scenarios });
    ctx.pc.listAll.mockResolvedValue(UP);

    ctx.svc.start('zone-seed', false, false, 'sr1');
    await waitForFinalization(ctx.runner);

    expect(ctx.redeploy.restartInOrder).toHaveBeenCalledWith(expect.anything(), 'zone-seed', ['spoke']);
    expect(ctx.runner.finalize).toHaveBeenCalledWith(expect.anything(), 0);
  });

  it('refuses to restart the bridges once another scenario run leased the stack during the seed', async () => {
    const scenarios = new ScenarioLeaseService();
    const ctx = makeService({ gate: scenarios });
    ctx.pc.listAll.mockResolvedValue(UP);
    ctx.runner.spawn.mockImplementation((_r, _cmd, args: string[]) => {
      if (args[2] === 'sim:seed')
        scenarios.acquire({ kind: 'stack', scenarioRunId: 'sr2', label: 'netris-agent-upgrade', nodeIndex: null });
      return Promise.resolve(0);
    });

    ctx.svc.start('zone-seed');
    await waitForFinalization(ctx.runner);

    expect(ctx.redeploy.restartInOrder).not.toHaveBeenCalled();
    expect(ctx.runner.finalize).toHaveBeenCalledWith(expect.anything(), 1);
  });

  it('scopes its overlay apply to the spoke namespace it is about to restart', async () => {
    const { svc, runner, rendered } = makeZoneService();

    svc.start('zone-seed');
    await waitForFinalization(runner);

    expect(rendered.applyOverlay).toHaveBeenCalledWith(undefined, { kind: 'namespaces', namespaces: ['spoke'] });
  });

  it('fails the run when a bridge does not come back, rather than reporting a clean seed', async () => {
    const { svc, runner, redeploy, overlay } = makeZoneService();
    redeploy.restartInOrder.mockResolvedValue(false);

    svc.start('zone-seed');
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    expect(overlay.recordApplied).not.toHaveBeenCalled();
  });

  it('restarts no bridge when a seed task failed', async () => {
    const { svc, runner, redeploy } = makeZoneService();
    runner.spawn.mockResolvedValue(1);

    svc.start('zone-seed');
    await waitForFinalization(runner);

    expect(redeploy.restartInOrder).not.toHaveBeenCalled();
  });

  it('restarts spoke-telegraf only once spoke is Ready, so a re-run against a settled stack passes', async () => {
    vi.useFakeTimers();
    try {
      const { svc, runner, pc, rendered } = makeService({ realRedeploy: true });
      const deps: Record<string, string[]> = { 'spoke-telegraf': ['spoke'], 'spoke-telegraf-manager': ['spoke'] };
      type Proc = { name: string; status: string; is_ready: string; has_ready_probe: boolean };
      const settled = (name: string): Proc => ({ name, status: 'Running', is_ready: 'Ready', has_ready_probe: true });
      const state = new Map(
        ['hub-api', 'redis', 'postgres', 'spoke', 'spoke-telegraf', 'spoke-telegraf-manager'].map((n) => [
          n,
          settled(n),
        ]),
      );
      // process-compose: a process (re)started while a dependency is not yet Ready is left Skipped,
      // and a started process's readiness probe lands two seconds later.
      const bounce = (name: string): void => {
        const skip = (deps[name] ?? []).some((d) => !procIsDepReady(state.get(d)));
        state.set(name, { name, status: skip ? 'Skipped' : 'Running', is_ready: '-', has_ready_probe: true });
        if (skip) return;
        setTimeout(() => {
          const p = state.get(name);
          if (p?.status === 'Running') state.set(name, { ...p, is_ready: 'Ready' });
        }, 2_000);
      };
      pc.listAll.mockImplementation(() => Promise.resolve([...state.values()]));
      pc.list.mockImplementation(() => Promise.resolve([...state.values()]));
      pc.restart.mockImplementation((name: string) => {
        bounce(name);
        return Promise.resolve();
      });
      pc.restartAndWait.mockImplementation((name: string) => {
        bounce(name);
        return Promise.resolve(state.get(name)?.status === 'Running');
      });
      pc.waitUntilDepReady.mockImplementation(async (name: string) => {
        for (let i = 0; i < 30; i++) {
          if (procIsDepReady(state.get(name))) return true;
          if (state.get(name)?.status !== 'Running') return false;
          await new Promise((r) => setTimeout(r, 1_000));
        }
        return false;
      });
      rendered.dependsGraph.mockResolvedValue(deps);
      rendered.catalogOrEmpty.mockResolvedValue(
        new Map(
          ['spoke', 'spoke-telegraf', 'spoke-telegraf-manager'].map((n) => [
            n,
            { namespace: 'spoke', label: n, port: null, disabled: false },
          ]),
        ),
      );

      svc.start('zone-seed');
      await vi.advanceTimersByTimeAsync(60_000);
      await waitForFinalization(runner);

      const log = runner.emit.mock.calls.map((c) => c[1]).join('');
      expect(log).toContain('  spoke restarted');
      expect(log).toContain('  spoke-telegraf restarted');
      expect(log).toContain('  spoke-telegraf-manager restarted');
      expect(runner.finalize.mock.calls[0][1]).toBe(0);
      expect(state.get('spoke-telegraf')?.status).toBe('Running');
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses a bridge the supervisor never booted with, naming the recreate that can start it', async () => {
    const { svc, runner, overlay } = makeZoneService();
    overlay.labBridges.mockReturnValue([{ proc: 'spoke' }, { proc: 'spoke-zone-1' }]);

    svc.start('zone-seed');
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    expect(devenvArgs(runner)).toEqual([]);
    const said = runner.emit.mock.calls.map((c) => c[1]).join('');
    expect(said).toContain('spoke-zone-1 is not supervised');
    expect(said).toContain('task down');
  });

  it('runs each task alone, so the dependency closure cannot start a second redis and postgres', async () => {
    const { svc, runner } = makeZoneService();

    svc.start('zone-seed');
    await waitForFinalization(runner);

    const calls = devenvArgs(runner);
    expect(calls).toHaveLength(3);
    for (const args of calls) expect(args.slice(-2)).toEqual(['--mode', 'single']);
  });

  it('refuses under the name of the process that is down, rather than timing out inside the seed', async () => {
    const { svc, runner, pc } = makeZoneService();
    pc.listAll.mockResolvedValue([
      { name: 'redis', status: 'Running' },
      { name: 'postgres', status: 'Running' },
    ]);

    svc.start('zone-seed');
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    expect(devenvArgs(runner)).toEqual([]);
    expect(runner.emit.mock.calls.map((c) => c[1]).join('')).toContain('hub-api is not up');
  });

  it('refuses rather than seeding blind when the process list cannot be read', async () => {
    const { svc, runner, pc } = makeZoneService();
    pc.listAll.mockRejectedValue(new Error('socket closed'));

    svc.start('zone-seed');
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    expect(devenvArgs(runner)).toEqual([]);
    expect(runner.emit.mock.calls.map((c) => c[1]).join('')).toContain('socket closed');
  });
});

describe('StackService applyBmRebake short-circuit', () => {
  const CHAIN_BASE = 'http://10.0.0.5:8000';
  const BAKE_ARGS = ['-m', 'local.ipxe_build', '--chain-base-url', CHAIN_BASE, '--stage'];
  const PROMOTE_ARGS = ['-m', 'local.ipxe_build', '--promote'];
  const RESTORE_ARGS = ['-m', 'local.ipxe_build', '--restore'];

  const bakeCalls = (runner: ReturnType<typeof makeService>['runner']) =>
    runner.spawnPty.mock.calls.filter((c) => c[2].includes('local.ipxe_build'));

  const spawnOrder = (runner: ReturnType<typeof makeService>['runner'], args: string[]): number => {
    const i = runner.spawn.mock.calls.findIndex((c) => JSON.stringify(c[2]) === JSON.stringify(args));
    return i < 0 ? -1 : runner.spawn.mock.invocationCallOrder[i];
  };

  const runFlip = (baked: boolean, setup: (m: ReturnType<typeof makeService>) => void = () => {}) => {
    const m = makeService();
    const { svc, pc, rendered, fleet } = m;
    commitAfterAnchor(fleet);
    fleet.isIpxeBakedFor.mockReturnValue(baked);
    rendered.refreshFleetYaml.mockResolvedValue('/state/fleet.yaml');
    pc.listAll.mockResolvedValue(READY_ALL);
    vi.spyOn(svc as unknown as { startFleetProcess: () => Promise<number> }, 'startFleetProcess').mockResolvedValue(0);
    setup(m);
    svc.start('fleet-planes-apply');
    return m;
  };

  const logOf = (runner: ReturnType<typeof makeService>['runner']) =>
    runner.emit.mock.calls.map((c) => String(c[1])).join('');

  it('skips the rebake when the topology reports iPXE baked for the desired chain url', async () => {
    const { runner, fleet } = runFlip(true);
    await waitForFinalization(runner);

    expect(fleet.isIpxeBakedFor).toHaveBeenCalledWith(CHAIN_BASE);
    expect(bakeCalls(runner)).toHaveLength(0);
    expect(spawnOrder(runner, PROMOTE_ARGS)).toBe(-1);
    expect(runner.emit.mock.calls.map((c) => String(c[1])).join('')).toContain(
      `iPXE already baked for ${CHAIN_BASE} — skipping the rebuild`,
    );
    expect(runner.finalize.mock.calls[0][1]).toBe(0);
  });

  it('stages the flip bake and promotes it before the swap', async () => {
    const { runner, rendered } = runFlip(false);
    await waitForFinalization(runner);

    expect(bakeCalls(runner)[0][2].at(-1)).toBe('--stage');
    expect(spawnOrder(runner, PROMOTE_ARGS)).toBeGreaterThan(0);
    expect(spawnOrder(runner, PROMOTE_ARGS)).toBeLessThan(rendered.applyOverlay.mock.invocationCallOrder[0]);
    expect(spawnOrder(runner, RESTORE_ARGS)).toBe(-1);
    expect(runner.finalize.mock.calls[0][1]).toBe(0);
  });

  it('restores a bake for the running spoke host when the flip aborts after the rebake', async () => {
    const { runner, rendered } = runFlip(false, ({ rendered }) => rendered.applyOverlay.mockResolvedValue(null));
    await waitForFinalization(runner);

    const applyAt = rendered.applyOverlay.mock.invocationCallOrder[0];
    expect(spawnOrder(runner, PROMOTE_ARGS)).toBeLessThan(applyAt);
    expect(spawnOrder(runner, RESTORE_ARGS)).toBeGreaterThan(applyAt);
    expect(runner.finalize.mock.calls[0][1]).toBe(1);
  });

  it('keeps the promoted bake when the failed apply already moved the spoke onto its host', async () => {
    const { runner } = runFlip(false, ({ rendered, pc }) => {
      rendered.applyOverlay.mockResolvedValue(null);
      pc.processInfo.mockResolvedValue({ environment: ['BRIDGE_URL=http://10.0.0.5:8001'] });
    });
    await waitForFinalization(runner);

    expect(spawnOrder(runner, PROMOTE_ARGS)).toBeGreaterThan(0);
    expect(spawnOrder(runner, RESTORE_ARGS)).toBe(-1);
    expect(runner.finalize.mock.calls[0][1]).toBe(1);
  });

  it('restores the previous bake when the overlay apply throws', async () => {
    const { runner } = runFlip(false, ({ rendered }) =>
      rendered.applyOverlay.mockRejectedValue(new Error('overlay apply refused')),
    );
    await waitForFinalization(runner);

    expect(spawnOrder(runner, RESTORE_ARGS)).toBeGreaterThan(spawnOrder(runner, PROMOTE_ARGS));
    expect(logOf(runner)).toContain('overlay apply refused');
  });

  it('aborts before the swap when the promote fails, naming task down && task up', async () => {
    const { runner, rendered } = runFlip(false, ({ runner }) =>
      runner.spawn.mockImplementation((_run: RunState, _cmd: string, args: string[]) =>
        Promise.resolve(args.includes('--promote') ? 1 : 0),
      ),
    );
    await waitForFinalization(runner);

    expect(rendered.applyOverlay).not.toHaveBeenCalled();
    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    expect(logOf(runner)).toContain('task down && task up');
  });

  it('aborts the planes flip when the live spoke BRIDGE_URL host differs from the bake stamp', async () => {
    const { runner } = runFlip(false, ({ fleet }) =>
      fleet.runningSpokeBakeMismatch.mockResolvedValue({
        running: 'http://192.168.200.1:8000',
        baked: 'http://10.0.0.5:8000',
      }),
    );
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    const log = logOf(runner);
    expect(log).not.toContain("starting the 'fleet' anchor");
    expect(log).toContain('task down && task up');
    expect(log).toContain('http://192.168.200.1:8000');
    expect(log).toContain('http://10.0.0.5:8000');
  });

  it('rebakes when the topology reports iPXE not baked for the desired chain url', async () => {
    const { runner } = runFlip(false);
    await waitForFinalization(runner);

    expect(bakeCalls(runner)).toHaveLength(1);
    expect(bakeCalls(runner)[0][2]).toEqual(BAKE_ARGS);
  });

  it('names the Docker Hub resolver when the bake fails on a refused lookup', async () => {
    const { svc, runner, fleet } = makeService();
    fleet.planesChangePending.mockReturnValue(true);
    runner.spawnPty.mockImplementation((run: RunState, _cmd: string, args: string[]) => {
      if (args.includes('local.ipxe_build'))
        run.lines.push('failed to solve: lookup registry-1.docker.io on 127.0.0.53:53: no such host\n');
      return Promise.resolve(1);
    });

    svc.start('fleet-planes-apply');
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    const log = runner.emit.mock.calls.map((c) => String(c[1])).join('');
    expect(log).toContain(
      'iPXE rebake needs Docker Hub — the resolver refused; fix DNS or pre-pull docker/dockerfile:1',
    );
    expect(log).toContain('iPXE rebake failed (exit 1)');
  });

  it('keeps the plain failure line when the bake fails for another reason', async () => {
    const { svc, runner, fleet } = makeService();
    fleet.planesChangePending.mockReturnValue(true);
    runner.spawnPty.mockImplementation((run: RunState) => {
      run.lines.push('make: *** [bin/snponly.efi] Error 2\n');
      return Promise.resolve(2);
    });

    svc.start('fleet-planes-apply');
    await waitForFinalization(runner);

    const log = runner.emit.mock.calls.map((c) => String(c[1])).join('');
    expect(log).not.toContain('needs Docker Hub');
    expect(log).toContain('iPXE rebake failed (exit 2)');
  });
});

describe('StackService reconcile — a split iPXE bake during a planes change', () => {
  it('refuses to bounce the spoke and names re-Apply when the running spoke disagrees with the stamp', async () => {
    const { svc, runner, fleet } = makeService();
    fleet.planesChangePending.mockReturnValue(true);
    fleet.runningSpokeBakeMismatch.mockResolvedValue({ running: 'http://10.0.0.5:8000', baked: 'http://10.0.0.9:8000' });

    svc.start('reconcile');
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    expect(runner.spawn.mock.calls.some((c) => c[1] === 'stack-reconcile')).toBe(false);
    expect(runner.emit.mock.calls.map((c) => String(c[1])).join('')).toContain(
      '[reconcile] refused: the running spoke serves http://10.0.0.5:8000 but the iPXE bake names http://10.0.0.9:8000 — re-Apply the planes change',
    );
  });

  it('reconciles as before when no planes change is pending', async () => {
    const { svc, runner, fleet } = makeService();
    fleet.planesChangePending.mockReturnValue(false);
    fleet.runningSpokeBakeMismatch.mockResolvedValue({ running: 'http://10.0.0.5:8000', baked: 'http://10.0.0.9:8000' });

    svc.start('reconcile');
    await waitForFinalization(runner);

    expect(runner.spawn.mock.calls.some((c) => c[1] === 'stack-reconcile')).toBe(true);
  });
});

describe('StackService fleet-add ops — one handler over the seed mode', () => {
  it('exposes the discoverable op beside the commissioning one as non-destructive fleet ops', () => {
    const { svc } = makeService();
    for (const id of ['fleet-add-commissioning', 'fleet-add-discoverable']) {
      const op = svc.ops().find((o) => o.id === id);
      expect(op?.section).toBe('fleet');
      expect(op?.destructive).toBe(false);
    }
    expect(svc.ops().find((o) => o.id === 'fleet-add-discoverable')?.label).toBe('Add discoverable nodes (+2)');
  });

  it('names the node prefix each add op appends, so an added node is recognizable by name', () => {
    const { svc } = makeService();
    const description = (id: string): string => svc.ops().find((o) => o.id === id)?.description ?? '';

    expect(description('fleet-add-commissioning')).toContain(`${ADDABLE_NODE_KINDS.commissioning.prefix}-`);
    expect(description('fleet-add-discoverable')).toContain(`${ADDABLE_NODE_KINDS.none.prefix}-`);
  });

  it('blocks while a fleet plane change is pending and names the kind it was adding', async () => {
    const { svc, runner, fleet } = makeService();
    fleet.planesChangePending.mockReturnValue(true);

    svc.start('fleet-add-discoverable');
    await waitForFinalization(runner);

    expect(runner.finalize.mock.calls[0][1]).toBe(1);
    expect(fleet.addSeededNodesConfig).not.toHaveBeenCalled();
    expect(runner.emit.mock.calls.map((c) => c[1]).join('')).toMatch(/\[discoverable\] blocked/);
  });

  it('appends discoverable nodes with seed none and commissioning nodes with seed commissioning', async () => {
    for (const [id, seed] of [
      ['fleet-add-discoverable', 'none'],
      ['fleet-add-commissioning', 'commissioning'],
    ]) {
      const { svc, fleet, runner } = makeService();
      fleet.planesChangePending.mockReturnValue(false);

      svc.start(id);
      await vi.waitFor(() => expect(fleet.addSeededNodesConfig).toHaveBeenCalledWith(seed, 2));
      await waitForFinalization(runner);

      expect(runner.emit.mock.calls.map((c) => c[1]).join('')).toMatch(/already has 2 \w+ node\(s\)/);
    }
  });

  it('names the slot-scoped node names each add op appends', () => {
    const { svc } = makeService();
    const description = (id: string) => svc.ops().find((o) => o.id === id)?.description ?? '';

    expect(description('fleet-add-commissioning')).toContain('onb-1');
    expect(description('fleet-add-commissioning')).toContain('s<slot>-onb-1');
    expect(description('fleet-add-discoverable')).toContain('disc-1');
    expect(description('fleet-add-discoverable')).toContain('s<slot>-disc-1');
  });

  it('logs each renamed legacy node before applying', async () => {
    const { svc, fleet, runner } = makeService();
    fleet.planesChangePending.mockReturnValue(false);
    fleet.addSeededNodesConfig.mockResolvedValue({
      added: [],
      existing: 2,
      renamed: [{ from: 'onb-1', to: 's3-onb-1' }],
    });

    svc.start('fleet-add-commissioning');
    await waitForFinalization(runner);

    expect(runner.emit.mock.calls.map((c) => c[1]).join('')).toContain('onb-1 → s3-onb-1');
  });
});
