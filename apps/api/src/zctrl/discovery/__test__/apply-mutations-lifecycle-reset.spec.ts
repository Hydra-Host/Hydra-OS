// Proves the discovery lifecycle reset runs in a post-commit locked transaction and skips when rented or busy.
// Prisma is a mock client whose $transaction hands a recording tx to each callback.
import { JobStatus, JobType, LifecycleJobPhase, Prisma, ServerLifecycleStatus, TeeCapability } from '@repo/database';
import type { LoggerService } from 'src/logger/logger.service';
import type { PrismaClient } from 'src/prisma/prisma.client';
import { describe, expect, it, vi } from 'vitest';
import { applyMutations } from '../apply-mutations';
import { mergeMutations } from '../merge-mutations';

const DEVICE_ID = 'dev-1';
const SERVER_ID = 'srv-1';

const fakeLogger = {
  log: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
} as unknown as LoggerService;

interface HarnessOptions {
  hardwareTxError?: Error;
  resetTxErrors?: Error[];
  deviceLocked?: boolean;
  serverStatus?: ServerLifecycleStatus | null;
  activeRentalId?: string | null;
  openLifecycleJob?: { id: string; jobType: JobType; phase: LifecycleJobPhase } | null;
  openLegacyJob?: { id: string; jobType: JobType; status: JobStatus } | null;
}

const makeHarness = (opts: HarnessOptions = {}) => {
  const {
    hardwareTxError,
    resetTxErrors = [],
    deviceLocked = true,
    serverStatus = ServerLifecycleStatus.OFFLINE,
    activeRentalId = null,
    openLifecycleJob = null,
    openLegacyJob = null,
  } = opts;

  const rootServerUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
  const txServerUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
  const deviceUpdate = vi.fn();
  const lockStatements: string[] = [];
  const deploymentFindFirst = vi.fn().mockResolvedValue(activeRentalId ? { id: activeRentalId } : null);
  const lifecycleJobFindFirst = vi.fn().mockResolvedValue(openLifecycleJob);
  const jobFindFirst = vi.fn().mockResolvedValue(openLegacyJob);
  const txLog: Array<{ phase: 'hardware' | 'reset'; serverUpdateCalls: number }> = [];

  let txCount = 0;
  let resetAttempt = 0;

  const $transaction = vi.fn(async (cb: (tx: unknown) => Promise<unknown>) => {
    txCount += 1;
    const isHardware = txCount === 1;
    if (isHardware && hardwareTxError) throw hardwareTxError;
    if (!isHardware) {
      const err = resetTxErrors[resetAttempt];
      resetAttempt += 1;
      if (err) throw err;
    }

    const txUpdateMany = vi.fn(async (args: unknown) => txServerUpdateMany(args));
    const $queryRaw = vi.fn(async (strings: TemplateStringsArray) => {
      const sql = strings.join('?');
      lockStatements.push(sql);
      if (sql.includes('FROM "Device"')) {
        return deviceLocked ? [{ id: DEVICE_ID }] : [];
      }
      if (sql.includes('FROM "Server"')) {
        return serverStatus === null ? [] : [{ id: SERVER_ID, lifecycleStatus: serverStatus }];
      }
      return [];
    });

    const result = await cb({
      $queryRaw,
      device: { update: deviceUpdate, findUnique: vi.fn().mockResolvedValue(null) },
      server: { updateMany: txUpdateMany },
      deployment: { findFirst: deploymentFindFirst },
      lifecycleJob: { findFirst: lifecycleJobFindFirst },
      job: { findFirst: jobFindFirst },
    });

    txLog.push({ phase: isHardware ? 'hardware' : 'reset', serverUpdateCalls: txUpdateMany.mock.calls.length });
    return result;
  });

  return {
    prisma: { $transaction, server: { updateMany: rootServerUpdateMany } } as unknown as PrismaClient,
    $transaction,
    rootServerUpdateMany,
    txServerUpdateMany,
    deviceUpdate,
    lockStatements,
    deploymentFindFirst,
    lifecycleJobFindFirst,
    jobFindFirst,
    txLog,
  };
};

const gatedResetCalls = (fn: ReturnType<typeof vi.fn>) =>
  fn.mock.calls.filter((call) => {
    const first = call[0] as { where?: { lifecycleStatus?: unknown } } | undefined;
    return first?.where?.lifecycleStatus !== undefined;
  });

describe('applyMutations — lifecycle reset', () => {
  it('locks Device then Server FOR UPDATE in a post-commit tx and resets an unrented idle server to INVENTORY', async () => {
    const h = makeHarness({ serverStatus: ServerLifecycleStatus.OFFLINE });

    await applyMutations(h.prisma, DEVICE_ID, { resetLifecycle: true }, fakeLogger, { jobId: 'ic-1' });

    expect(h.$transaction).toHaveBeenCalledTimes(2);
    expect(h.txLog).toEqual([
      { phase: 'hardware', serverUpdateCalls: 0 },
      { phase: 'reset', serverUpdateCalls: 1 },
    ]);
    expect(h.lockStatements).toHaveLength(2);
    expect(h.lockStatements[0]).toContain('FROM "Device"');
    expect(h.lockStatements[0]).toContain('"deletedAt" IS NULL FOR UPDATE');
    expect(h.lockStatements[1]).toContain('FROM "Server"');
    expect(h.lockStatements[1]).toContain('FOR UPDATE');
    expect(h.rootServerUpdateMany).not.toHaveBeenCalled();
    expect(gatedResetCalls(h.txServerUpdateMany)).toHaveLength(1);
    expect(h.txServerUpdateMany).toHaveBeenCalledWith({
      where: {
        deviceId: DEVICE_ID,
        lifecycleStatus: {
          in: [ServerLifecycleStatus.DEPROVISIONING, ServerLifecycleStatus.INVENTORY, ServerLifecycleStatus.OFFLINE],
        },
      },
      data: { lifecycleStatus: ServerLifecycleStatus.INVENTORY },
    });
    expect(h.lifecycleJobFindFirst).toHaveBeenCalledWith({
      where: {
        deviceId: DEVICE_ID,
        phase: { notIn: [LifecycleJobPhase.COMPLETED, LifecycleJobPhase.FAILED, LifecycleJobPhase.ABORTED] },
        NOT: { id: 'ic-1', jobType: JobType.InventoryCollection },
      },
      select: { id: true, jobType: true, phase: true },
    });
    expect(h.deviceUpdate).not.toHaveBeenCalled();
  });

  it('does not exclude any InventoryCollection job when jobId is omitted', async () => {
    const h = makeHarness({ serverStatus: ServerLifecycleStatus.OFFLINE });

    await applyMutations(h.prisma, DEVICE_ID, { resetLifecycle: true }, fakeLogger);

    expect(h.lifecycleJobFindFirst).toHaveBeenCalledWith({
      where: {
        deviceId: DEVICE_ID,
        phase: { notIn: [LifecycleJobPhase.COMPLETED, LifecycleJobPhase.FAILED, LifecycleJobPhase.ABORTED] },
      },
      select: { id: true, jobType: true, phase: true },
    });
  });

  it.each([ServerLifecycleStatus.OFFLINE, ServerLifecycleStatus.DEPROVISIONING])(
    'suppresses the reset for a %s server with an active rental while keeping hardware mutations',
    async (status) => {
      const h = makeHarness({ serverStatus: status, activeRentalId: 'dep-1' });

      await applyMutations(
        h.prisma,
        DEVICE_ID,
        { resetLifecycle: true, serverUpdate: { teeCapable: TeeCapability.TRUE } },
        fakeLogger,
      );

      expect(h.$transaction).toHaveBeenCalledTimes(2);
      expect(h.deploymentFindFirst).toHaveBeenCalledWith({
        where: { serverId: SERVER_ID, endDate: null },
        select: { id: true },
      });
      expect(h.rootServerUpdateMany).not.toHaveBeenCalled();
      expect(gatedResetCalls(h.txServerUpdateMany)).toHaveLength(0);
      expect(h.txServerUpdateMany).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    { status: ServerLifecycleStatus.DEPROVISIONING, jobType: JobType.Deprovision, phase: LifecycleJobPhase.RUNNING },
    { status: ServerLifecycleStatus.OFFLINE, jobType: JobType.Provision, phase: LifecycleJobPhase.REQUESTED },
    { status: ServerLifecycleStatus.OFFLINE, jobType: JobType.Reprovision, phase: LifecycleJobPhase.DISPATCHED },
    { status: ServerLifecycleStatus.OFFLINE, jobType: JobType.Reboot, phase: LifecycleJobPhase.AUTHORIZING },
    { status: ServerLifecycleStatus.OFFLINE, jobType: JobType.Benchmarks, phase: LifecycleJobPhase.RUNNING },
    { status: ServerLifecycleStatus.OFFLINE, jobType: JobType.Commission, phase: LifecycleJobPhase.AWAITING_PHONE_HOME },
  ])(
    'suppresses the reset for a $status server with an open $jobType lifecycle job ($phase)',
    async ({ status, jobType, phase }) => {
      const h = makeHarness({
        serverStatus: status,
        openLifecycleJob: { id: 'lj-1', jobType, phase },
      });

      await applyMutations(h.prisma, DEVICE_ID, { resetLifecycle: true }, fakeLogger, { jobId: 'ic-1' });

      expect(h.rootServerUpdateMany).not.toHaveBeenCalled();
      expect(gatedResetCalls(h.txServerUpdateMany)).toHaveLength(0);
    },
  );

  it.each([JobStatus.Pending, JobStatus.InProgress])(
    'suppresses the reset when an open legacy Job (%s) exists',
    async (jobStatus) => {
      const h = makeHarness({
        serverStatus: ServerLifecycleStatus.OFFLINE,
        openLegacyJob: { id: 'legacy-1', jobType: JobType.Provision, status: jobStatus },
      });

      await applyMutations(h.prisma, DEVICE_ID, { resetLifecycle: true }, fakeLogger, { jobId: 'ic-1' });

      expect(h.jobFindFirst).toHaveBeenCalledWith({
        where: { deviceId: DEVICE_ID, status: { in: [JobStatus.Pending, JobStatus.InProgress] } },
        select: { id: true, jobType: true, status: true },
      });
      expect(h.rootServerUpdateMany).not.toHaveBeenCalled();
      expect(gatedResetCalls(h.txServerUpdateMany)).toHaveLength(0);
    },
  );

  it('suppresses the reset when the device is soft-deleted or moved to a non-resettable status before locking', async () => {
    const deleted = makeHarness({ deviceLocked: false });
    await applyMutations(deleted.prisma, DEVICE_ID, { resetLifecycle: true }, fakeLogger);
    expect(gatedResetCalls(deleted.txServerUpdateMany)).toHaveLength(0);

    const moved = makeHarness({ serverStatus: ServerLifecycleStatus.PROVISIONING });
    await applyMutations(moved.prisma, DEVICE_ID, { resetLifecycle: true }, fakeLogger);
    expect(gatedResetCalls(moved.txServerUpdateMany)).toHaveLength(0);
  });

  it('issues no reset when the hardware transaction fails', async () => {
    const h = makeHarness({ hardwareTxError: new Error('commit failed') });

    await expect(applyMutations(h.prisma, DEVICE_ID, { resetLifecycle: true }, fakeLogger)).rejects.toThrow(
      'commit failed',
    );

    expect(h.$transaction).toHaveBeenCalledTimes(1);
    expect(h.rootServerUpdateMany).not.toHaveBeenCalled();
    expect(gatedResetCalls(h.txServerUpdateMany)).toHaveLength(0);
  });

  it('retries the reset transaction on a Prisma transaction conflict (P2034)', async () => {
    const conflict = new Prisma.PrismaClientKnownRequestError('deadlock detected', {
      code: 'P2034',
      clientVersion: '7.0.0',
    });
    const h = makeHarness({ resetTxErrors: [conflict] });

    await applyMutations(h.prisma, DEVICE_ID, { resetLifecycle: true }, fakeLogger, { baseBackoffMs: 1 });

    expect(h.$transaction).toHaveBeenCalledTimes(3);
    expect(gatedResetCalls(h.txServerUpdateMany)).toHaveLength(1);
  });

  it('issues no gated reset when the mutation does not request one', async () => {
    const h = makeHarness();

    await applyMutations(h.prisma, DEVICE_ID, { serverUpdate: { teeCapable: TeeCapability.TRUE } }, fakeLogger);

    expect(h.$transaction).toHaveBeenCalledTimes(1);
    expect(h.rootServerUpdateMany).not.toHaveBeenCalled();
    expect(gatedResetCalls(h.txServerUpdateMany)).toHaveLength(0);
  });

  it('issues the gated reset once when the request survives a later merge', async () => {
    const h = makeHarness();
    const merged = mergeMutations(mergeMutations({}, { resetLifecycle: true }), { warnings: ['x'] });

    await applyMutations(h.prisma, DEVICE_ID, merged, fakeLogger);

    expect(gatedResetCalls(h.txServerUpdateMany)).toHaveLength(1);
  });
});
