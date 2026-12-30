// Proves against a live DB that discovery never resets lifecycleStatus while an active rental or open job exists,
// including under concurrent rental/job creation races and with device-effects wired.
import { PrismaPg } from '@prisma/adapter-pg';
import {
  DeploymentType,
  JobStatus,
  JobType,
  LifecycleJobPhase,
  RequestSource,
  ServerLifecycleStatus,
  TeeCapability,
} from '@repo/database';
import { randomUUID } from 'node:crypto';
import type { LoggerService } from 'src/logger/logger.service';
import { composeAuditedClient } from 'src/prisma/audited-client';
import { PrismaClient } from 'src/prisma/prisma.client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { applyMutations } from '../apply-mutations';
import type { CollectorContext } from '../collectors/collector.types';
import { LifecycleComposer } from '../composers/lifecycle.composer';

const logger = {
  log: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  verbose: vi.fn(),
} as unknown as LoggerService;

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('discovery lifecycle reset (integration, live DB)', () => {
  let prisma: PrismaClient;
  let competitorPrisma: PrismaClient;
  let observerPrisma: PrismaClient;
  const orgId = randomUUID();
  const userId = randomUUID();
  const deviceIds: string[] = [];
  const composer = new LifecycleComposer();

  const createDevice = async (lifecycleStatus: ServerLifecycleStatus) => {
    const device = await prisma.device.create({
      data: { name: `lc-${randomUUID().slice(0, 8)}`, server: { create: { lifecycleStatus } } },
      include: { server: true },
    });
    deviceIds.push(device.id);
    if (!device.server) throw new Error('expected server row');
    return { deviceId: device.id, serverId: device.server.id };
  };

  const snapshot = async (deviceId: string): Promise<CollectorContext> => ({
    runId: randomUUID(),
    deviceId,
    device: await prisma.device.findUniqueOrThrow({ where: { id: deviceId }, include: { server: true } }),
    rawBundle: {},
    logger,
    resolveInterfaceName: (name) => name,
    zoneEastWestNetworkType: null,
    zoneDefaultEgressType: null,
  });

  const serverOf = async (deviceId: string) => prisma.server.findUniqueOrThrow({ where: { deviceId } });

  const createRental = (serverId: string, endDate: Date | null = null) =>
    prisma.deployment.create({
      data: {
        nickname: `lc-dep-${randomUUID().slice(0, 8)}`,
        startDate: new Date(),
        endDate,
        type: DeploymentType.SELF_SERVICE,
        serverId,
        customerId: orgId,
        deployerId: userId,
      },
    });

  const createLifecycleJob = (deviceId: string, jobType: JobType, phase: LifecycleJobPhase, id = randomUUID()) =>
    prisma.lifecycleJob.create({
      data: { id, deviceId, jobType, phase, payload: {}, source: RequestSource.SYSTEM },
    });

  const createLegacyJob = (deviceId: string, jobType: JobType, status: JobStatus) =>
    prisma.job.create({
      data: { deviceId, jobType, status, job: {} },
    });

  const waitUntilBlockedBy = async (
    competitorPid: number,
    expectedTable: 'Device' | 'Server',
    timeoutMs = 5_000,
  ) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const rows = await observerPrisma.$queryRaw<
        { pid: number; waitEventType: string | null; waitEvent: string | null; query: string }[]
      >`
        SELECT pid, wait_event_type AS "waitEventType", wait_event AS "waitEvent", query
        FROM pg_stat_activity
        WHERE datname = current_database()
          AND state = 'active'
          AND ${competitorPid} = ANY(pg_blocking_pids(pid))
      `;
      const match = rows.find((r) => r.query.includes(`FROM "${expectedTable}"`) && r.query.includes('FOR UPDATE'));
      if (match) return match;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`Timed out waiting for FOR UPDATE on "${expectedTable}" to block on pid ${competitorPid}`);
  };

  beforeAll(async () => {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error('DATABASE_URL is required for this integration test');
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
    competitorPrisma = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
    observerPrisma = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
    await prisma.organization.create({ data: { id: orgId, name: `lc-org-${orgId}`, tenantType: 'SupplyCustomer' } });
    await prisma.user.create({ data: { id: userId, email: `lc-user-${userId}@example.com` } });
  });

  afterEach(async () => {
    if (deviceIds.length === 0) return;
    await prisma.lifecycleJob.deleteMany({ where: { deviceId: { in: deviceIds } } });
    await prisma.job.deleteMany({ where: { deviceId: { in: deviceIds } } });
    await prisma.deployment.deleteMany({ where: { server: { deviceId: { in: deviceIds } } } });
    await prisma.server.deleteMany({ where: { deviceId: { in: deviceIds } } });
    await prisma.device.deleteMany({ where: { id: { in: deviceIds } } });
    deviceIds.length = 0;
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: userId } });
    await prisma.organization.deleteMany({ where: { id: orgId } });
    await observerPrisma.$disconnect();
    await competitorPrisma.$disconnect();
    await prisma.$disconnect();
  });

  it('keeps a PROVISIONING written after the run snapshotted INVENTORY', async () => {
    const { deviceId } = await createDevice(ServerLifecycleStatus.INVENTORY);
    const mutation = await composer.compose(await snapshot(deviceId));

    await prisma.server.update({ where: { deviceId }, data: { lifecycleStatus: ServerLifecycleStatus.PROVISIONING } });
    await applyMutations(prisma, deviceId, mutation, logger);

    expect((await serverOf(deviceId)).lifecycleStatus).toBe(ServerLifecycleStatus.PROVISIONING);
  });

  it('resets an unrented idle OFFLINE server to INVENTORY', async () => {
    const { deviceId } = await createDevice(ServerLifecycleStatus.OFFLINE);
    const mutation = await composer.compose(await snapshot(deviceId));

    await applyMutations(prisma, deviceId, mutation, logger);

    expect((await serverOf(deviceId)).lifecycleStatus).toBe(ServerLifecycleStatus.INVENTORY);
  });

  it.each([ServerLifecycleStatus.OFFLINE, ServerLifecycleStatus.DEPROVISIONING])(
    'keeps a %s server unchanged when an active rental exists while still applying hardware mutations',
    async (status) => {
      const { deviceId, serverId } = await createDevice(status);
      await createRental(serverId, null);
      const mutation = await composer.compose(await snapshot(deviceId));

      await applyMutations(
        prisma,
        deviceId,
        { ...mutation, serverUpdate: { teeCapable: TeeCapability.TRUE } },
        logger,
      );

      const server = await serverOf(deviceId);
      expect(server.lifecycleStatus).toBe(status);
      expect(server.teeCapable).toBe(TeeCapability.TRUE);
    },
  );

  it('resets an OFFLINE server to INVENTORY when its only rental has ended', async () => {
    const { deviceId, serverId } = await createDevice(ServerLifecycleStatus.OFFLINE);
    await createRental(serverId, new Date());
    const mutation = await composer.compose(await snapshot(deviceId));

    await applyMutations(prisma, deviceId, mutation, logger);

    expect((await serverOf(deviceId)).lifecycleStatus).toBe(ServerLifecycleStatus.INVENTORY);
  });

  it('keeps a DEPROVISIONING server DEPROVISIONING when an open Deprovision lifecycle job exists', async () => {
    const { deviceId } = await createDevice(ServerLifecycleStatus.DEPROVISIONING);
    await createLifecycleJob(deviceId, JobType.Deprovision, LifecycleJobPhase.RUNNING);
    const mutation = await composer.compose(await snapshot(deviceId));

    await applyMutations(prisma, deviceId, mutation, logger, { jobId: randomUUID() });

    expect((await serverOf(deviceId)).lifecycleStatus).toBe(ServerLifecycleStatus.DEPROVISIONING);
  });

  it('keeps an OFFLINE server OFFLINE when any non-terminal non-self lifecycle job exists', async () => {
    const { deviceId } = await createDevice(ServerLifecycleStatus.OFFLINE);
    await createLifecycleJob(deviceId, JobType.Provision, LifecycleJobPhase.REQUESTED);
    const mutation = await composer.compose(await snapshot(deviceId));

    await applyMutations(prisma, deviceId, mutation, logger, { jobId: randomUUID() });

    expect((await serverOf(deviceId)).lifecycleStatus).toBe(ServerLifecycleStatus.OFFLINE);
  });

  it('resets an unrented OFFLINE server when only its own InventoryCollection lifecycle job is open', async () => {
    const { deviceId } = await createDevice(ServerLifecycleStatus.OFFLINE);
    const ownJobId = randomUUID();
    await createLifecycleJob(deviceId, JobType.InventoryCollection, LifecycleJobPhase.RUNNING, ownJobId);
    const mutation = await composer.compose(await snapshot(deviceId));

    await applyMutations(prisma, deviceId, mutation, logger, { jobId: ownJobId });

    expect((await serverOf(deviceId)).lifecycleStatus).toBe(ServerLifecycleStatus.INVENTORY);
  });

  it('keeps an OFFLINE server OFFLINE when a different InventoryCollection lifecycle job is open', async () => {
    const { deviceId } = await createDevice(ServerLifecycleStatus.OFFLINE);
    await createLifecycleJob(deviceId, JobType.InventoryCollection, LifecycleJobPhase.RUNNING, randomUUID());
    const mutation = await composer.compose(await snapshot(deviceId));

    await applyMutations(prisma, deviceId, mutation, logger, { jobId: randomUUID() });

    expect((await serverOf(deviceId)).lifecycleStatus).toBe(ServerLifecycleStatus.OFFLINE);
  });

  it('resets an OFFLINE server when all prior lifecycle jobs are terminal', async () => {
    const { deviceId } = await createDevice(ServerLifecycleStatus.OFFLINE);
    await createLifecycleJob(deviceId, JobType.Provision, LifecycleJobPhase.COMPLETED);
    await createLifecycleJob(deviceId, JobType.Deprovision, LifecycleJobPhase.FAILED);
    await createLifecycleJob(deviceId, JobType.Reboot, LifecycleJobPhase.ABORTED);
    const mutation = await composer.compose(await snapshot(deviceId));

    await applyMutations(prisma, deviceId, mutation, logger);

    expect((await serverOf(deviceId)).lifecycleStatus).toBe(ServerLifecycleStatus.INVENTORY);
  });

  it.each([JobStatus.Pending, JobStatus.InProgress])(
    'keeps an OFFLINE server OFFLINE when an open legacy Job (%s) exists',
    async (status) => {
      const { deviceId } = await createDevice(ServerLifecycleStatus.OFFLINE);
      await createLegacyJob(deviceId, JobType.Provision, status);
      const mutation = await composer.compose(await snapshot(deviceId));

      await applyMutations(prisma, deviceId, mutation, logger);

      expect((await serverOf(deviceId)).lifecycleStatus).toBe(ServerLifecycleStatus.OFFLINE);
    },
  );

  it('resets an OFFLINE server when prior legacy Jobs are settled', async () => {
    const { deviceId } = await createDevice(ServerLifecycleStatus.OFFLINE);
    await createLegacyJob(deviceId, JobType.Commission, JobStatus.Completed);
    await createLegacyJob(deviceId, JobType.Reboot, JobStatus.Failed);
    const mutation = await composer.compose(await snapshot(deviceId));

    await applyMutations(prisma, deviceId, mutation, logger);

    expect((await serverOf(deviceId)).lifecycleStatus).toBe(ServerLifecycleStatus.INVENTORY);
  });

  it('serializes against an in-flight rental creation tx and keeps status OFFLINE once it commits', async () => {
    const { deviceId, serverId } = await createDevice(ServerLifecycleStatus.OFFLINE);
    const rentalInserted = deferred<number>();
    const releaseRental = deferred();

    const rentalTx = competitorPrisma.$transaction(async (tx) => {
      const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      await tx.deployment.create({
        data: {
          nickname: `race-dep-${randomUUID().slice(0, 8)}`,
          startDate: new Date(),
          endDate: null,
          type: DeploymentType.SELF_SERVICE,
          serverId,
          customerId: orgId,
          deployerId: userId,
        },
      });
      rentalInserted.resolve(pid);
      await releaseRental.promise;
    });

    const competitorPid = await rentalInserted.promise;

    let resetFinished = false;
    const resetPromise = applyMutations(prisma, deviceId, { resetLifecycle: true }, logger).then((res) => {
      resetFinished = true;
      return res;
    });

    try {
      const blocked = await waitUntilBlockedBy(competitorPid, 'Server');
      expect(blocked.waitEventType).toBe('Lock');
      expect(resetFinished).toBe(false);
    } finally {
      releaseRental.resolve();
    }
    await Promise.all([rentalTx, resetPromise]);

    expect((await serverOf(deviceId)).lifecycleStatus).toBe(ServerLifecycleStatus.OFFLINE);
  });

  it('serializes against an in-flight LifecycleJob creation tx and keeps status OFFLINE once it commits', async () => {
    const { deviceId } = await createDevice(ServerLifecycleStatus.OFFLINE);
    const jobInserted = deferred<number>();
    const releaseJob = deferred();

    const jobTx = competitorPrisma.$transaction(async (tx) => {
      const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      await tx.lifecycleJob.create({
        data: {
          deviceId,
          jobType: JobType.Provision,
          phase: LifecycleJobPhase.REQUESTED,
          payload: {},
          source: RequestSource.API,
        },
      });
      jobInserted.resolve(pid);
      await releaseJob.promise;
    });

    const competitorPid = await jobInserted.promise;

    let resetFinished = false;
    const resetPromise = applyMutations(prisma, deviceId, { resetLifecycle: true }, logger).then((res) => {
      resetFinished = true;
      return res;
    });

    try {
      const blocked = await waitUntilBlockedBy(competitorPid, 'Device');
      expect(blocked.waitEventType).toBe('Lock');
      expect(resetFinished).toBe(false);
    } finally {
      releaseJob.resolve();
    }
    await Promise.all([jobTx, resetPromise]);

    expect((await serverOf(deviceId)).lifecycleStatus).toBe(ServerLifecycleStatus.OFFLINE);
  });

  it('resets OFFLINE to INVENTORY when a concurrent in-flight rental creation tx rolls back', async () => {
    const { deviceId, serverId } = await createDevice(ServerLifecycleStatus.OFFLINE);
    const rentalInserted = deferred<number>();
    const abortRental = deferred();

    const rentalTx = competitorPrisma
      .$transaction(async (tx) => {
        const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        await tx.deployment.create({
          data: {
            nickname: `race-abort-${randomUUID().slice(0, 8)}`,
            startDate: new Date(),
            endDate: null,
            type: DeploymentType.SELF_SERVICE,
            serverId,
            customerId: orgId,
            deployerId: userId,
          },
        });
        rentalInserted.resolve(pid);
        await abortRental.promise;
        throw new Error('rental rolled back');
      })
      .catch(() => undefined);

    const competitorPid = await rentalInserted.promise;

    let resetFinished = false;
    const resetPromise = applyMutations(prisma, deviceId, { resetLifecycle: true }, logger).then((res) => {
      resetFinished = true;
      return res;
    });

    try {
      const blocked = await waitUntilBlockedBy(competitorPid, 'Server');
      expect(blocked.waitEventType).toBe('Lock');
      expect(resetFinished).toBe(false);
    } finally {
      abortRental.resolve();
    }
    await Promise.all([rentalTx, resetPromise]);

    expect((await serverOf(deviceId)).lifecycleStatus).toBe(ServerLifecycleStatus.INVENTORY);
  });

  it('fires device-effects only when the reset actually updates status', async () => {
    const statusEffectsQueue = { add: vi.fn().mockResolvedValue(undefined) };
    const redisPubSub = { publish: vi.fn().mockResolvedValue(undefined) };
    const eventBus = { emit: vi.fn() };
    const audited = composeAuditedClient(
      prisma,
      { statusEffectsQueue, redisPubSub, eventBus, logger },
      () => null,
    ) as unknown as PrismaClient;

    const rented = await createDevice(ServerLifecycleStatus.DEPROVISIONING);
    await createRental(rented.serverId, null);
    await applyMutations(audited, rented.deviceId, { resetLifecycle: true }, logger);
    expect(redisPubSub.publish).not.toHaveBeenCalled();
    expect(statusEffectsQueue.add).not.toHaveBeenCalled();

    const idleOffline = await createDevice(ServerLifecycleStatus.OFFLINE);
    await applyMutations(audited, idleOffline.deviceId, { resetLifecycle: true }, logger);
    expect(redisPubSub.publish).toHaveBeenCalledTimes(1);
    expect(statusEffectsQueue.add).not.toHaveBeenCalled();

    const idleDeprov = await createDevice(ServerLifecycleStatus.DEPROVISIONING);
    await applyMutations(audited, idleDeprov.deviceId, { resetLifecycle: true }, logger);
    expect(redisPubSub.publish).toHaveBeenCalledTimes(2);
    expect(statusEffectsQueue.add).toHaveBeenCalledTimes(1);
    expect(statusEffectsQueue.add).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        deviceId: idleDeprov.deviceId,
        fromStatus: ServerLifecycleStatus.DEPROVISIONING,
        toStatus: ServerLifecycleStatus.INVENTORY,
      }),
      expect.any(Object),
    );
  });
});
