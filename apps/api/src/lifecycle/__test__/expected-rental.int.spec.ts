// Proves on a real Postgres that a deprovision that names its expected rental is refused under the device claim with no
// trace when the rental differs. The harness has no Redis: the real claim runs on a double of its two commands.
import { PLUGIN_EVENT_BUS } from '@hydrahost/plugin-sdk';
import { getQueueToken } from '@nestjs/bullmq';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { ActiveRecordRegistry } from '@repo/active-record';
import {
  createPrismaClient,
  DeploymentType,
  DeviceRole,
  DeviceStatus,
  DeviceTokenContext,
  DeviceTokenStatus,
  JobType,
  LifecycleJobPhase,
  RequestSource,
  type PrismaClient,
} from '@repo/database';
import { LIFECYCLE_SCHEDULED_QUEUE, LIFECYCLE_WATCHDOG_QUEUE } from '@repo/lifecycle';
import { randomUUID } from 'node:crypto';
import { createFreshDatabase, type FreshDatabase } from 'src/__test__/fresh-database';
import { ContextService } from 'src/common/context/context.service';
import { ConfigAtomWriter, REDIS_CLIENT } from 'src/common/redis';
import { deviceLifecycleClaim } from 'src/common/redis/redis-keys';
import { DeviceSecretService } from 'src/device-secret/device-secret.service';
import { DeviceTokensService } from 'src/device-tokens/device-tokens.service';
import { NotificationPublisherService } from 'src/notifications/notification-publisher.service';
import { HostPluginGateBus } from 'src/plugin-host/host-plugin-gate-bus';
import { PrismaClient as InjectedPrismaClient } from 'src/prisma/prisma.client';
import { ReservationsService } from 'src/reservations/reservations.service';
import { DeviceContextService } from 'src/zctrl/device-context.service';
import { DeviceRecordPublisher } from 'src/zctrl/device-record/device-record-publisher.service';
import { ZctrlDeprovisionService } from 'src/zctrl/lifecycle/deprovision.service';
import { LifecyclePreparationService } from 'src/zctrl/lifecycle/lifecycle-preparation.service';
import { ZctrlQueueService } from 'src/zctrl/queue/zctrl-queue.service';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClusterNetworkService } from '../cluster-network.service';
import { DeviceLifecycleClaim } from '../device-lifecycle-claim';
import { HostPluginLifecycleRequests } from '../host-plugin-lifecycle-requests';
import { LifecycleService } from '../lifecycle.service';
import { MaintenanceGateService } from '../maintenance-gate.service';
import { DeprovisionOperation } from '../operations/deprovision.operation';
import { PowerControlOperation } from '../operations/power-control.operation';
import { ProvisionOperation } from '../operations/provision.operation';
import { RebootOperation } from '../operations/reboot.operation';
import { ReprovisionOperation } from '../operations/reprovision.operation';

describe('a deprovision that names its expected rental (integration, live DB)', () => {
  const orgId = randomUUID();
  const otherOrgId = randomUUID();
  const userId = randomUUID();
  const zoneId = randomUUID();
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const eventBus = { emit: vi.fn(), on: vi.fn(), off: vi.fn() };
  const gateBus = { runGate: vi.fn(), register: vi.fn(), markFailClosed: vi.fn() };
  const clusterNetwork = { detach: vi.fn() };
  const preparation = { prepareForDeprovision: vi.fn() };
  const zctrlDeprovision = { deprovisionDevice: vi.fn() };
  const claims = new Map<string, string>();
  const redis = {
    set: vi.fn(async (key: string, token: string) => {
      if (claims.has(key)) return null;
      claims.set(key, token);
      return 'OK';
    }),
    eval: vi.fn(async (_script: string, _keys: number, key: string, token: string) =>
      claims.get(key) === token && claims.delete(key) ? 1 : 0,
    ),
  };
  let database: FreshDatabase;
  let prisma: PrismaClient;
  let requests: HostPluginLifecycleRequests;
  let deviceId: string;
  let serverId: string;

  const startRental = async (customerId = orgId) => {
    const reservation = await prisma.reservation.create({ data: { reserverId: userId, customerId } });
    const deployment = await prisma.deployment.create({
      data: {
        startDate: new Date(),
        type: DeploymentType.SELF_SERVICE,
        serverId,
        reservationId: reservation.id,
        deployerId: userId,
        customerId,
      },
    });
    await prisma.deviceToken.create({
      data: {
        deviceId,
        deploymentId: deployment.id,
        context: DeviceTokenContext.DEPLOYMENT_OS,
        tokenHash: randomUUID(),
        displayId: 'it-expected-rental',
        status: DeviceTokenStatus.ACTIVE,
      },
    });
    return deployment.id;
  };
  const endRental = async (id: string) => {
    await prisma.deviceToken.deleteMany({ where: { deploymentId: id } });
    await prisma.deployment.update({ where: { id }, data: { endDate: new Date() } });
  };
  /** Runs once the request holds the device, before anything that it checks there. */
  const afterClaim = (change: () => Promise<unknown>) =>
    redis.set.mockImplementationOnce(async (key, token) => {
      claims.set(key, token);
      await change();
      return 'OK';
    });

  const actor = () => ({ deviceId, userId, source: RequestSource.UI, triggeredByEmail: 'ops@example.com' });
  const endRequest = (expectedDeploymentId?: string, organizationId = orgId) =>
    requests.requestDeprovision({ ...actor(), organizationId, expectedDeploymentId });
  const wipeRequest = (expectedDeploymentId?: null) =>
    requests.requestLifecycleDeprovision({ ...actor(), expectedDeploymentId });

  const state = async () => ({
    jobs: await prisma.lifecycleJob.count({ where: { deviceId } }),
    open: await prisma.deployment.findMany({
      where: { serverId, endDate: null },
      select: { id: true, reservation: { select: { endDate: true } } },
    }),
    activeTokens: await prisma.deviceToken.count({ where: { deviceId, status: DeviceTokenStatus.ACTIVE } }),
  });
  const untouched = (id: string | null) => ({
    jobs: 0,
    open: id ? [{ id, reservation: { endDate: null } }] : [],
    activeTokens: id ? 1 : 0,
  });
  const expectNoSideEffect = () => {
    for (const effect of [
      gateBus.runGate,
      clusterNetwork.detach,
      preparation.prepareForDeprovision,
      zctrlDeprovision.deprovisionDevice,
      eventBus.emit,
    ]) {
      expect(effect).not.toHaveBeenCalled();
    }
  };

  beforeAll(async () => {
    database = await createFreshDatabase('it_expected_rental');
    prisma = createPrismaClient({ connectionString: database.url });
    ActiveRecordRegistry.configureForTest(prisma, null);
    for (const id of [orgId, otherOrgId]) {
      await prisma.organization.create({ data: { id, name: `it-${id}`, tenantType: 'SupplyCustomer' } });
    }
    await prisma.user.create({ data: { id: userId, email: `it-${userId}@example.com` } });
    await prisma.zone.create({ data: { id: zoneId, name: `it-${zoneId}`, organizationId: orgId } });

    const moduleRef = await Test.createTestingModule({
      providers: [
        HostPluginLifecycleRequests,
        LifecycleService,
        DeprovisionOperation,
        DeviceTokensService,
        DeviceLifecycleClaim,
        { provide: REDIS_CLIENT, useValue: redis },
        { provide: InjectedPrismaClient, useValue: prisma },
        { provide: LifecyclePreparationService, useValue: preparation },
        { provide: ZctrlDeprovisionService, useValue: zctrlDeprovision },
        { provide: ClusterNetworkService, useValue: clusterNetwork },
        { provide: PLUGIN_EVENT_BUS, useValue: eventBus },
        { provide: HostPluginGateBus, useValue: gateBus },
        { provide: DeviceContextService, useValue: { resolve: vi.fn(), getDeviceZoneId: vi.fn() } },
        { provide: NotificationPublisherService, useValue: { clearHref: vi.fn().mockResolvedValue(undefined) } },
        { provide: ConfigService, useValue: { getOrThrow: () => 'it-expected-rental-pepper', get: () => undefined } },
        { provide: ContextService, useValue: { deviceIdentity: undefined, identity: undefined } },
        { provide: ConfigAtomWriter, useValue: { delKey: vi.fn() } },
        { provide: DeviceSecretService, useValue: {} },
        { provide: DeviceRecordPublisher, useValue: { writeForDevice: vi.fn() } },
        { provide: getQueueToken(LIFECYCLE_SCHEDULED_QUEUE), useValue: {} },
        { provide: getQueueToken(LIFECYCLE_WATCHDOG_QUEUE), useValue: {} },
        { provide: RebootOperation, useValue: {} },
        { provide: PowerControlOperation, useValue: {} },
        { provide: ReprovisionOperation, useValue: {} },
        { provide: ProvisionOperation, useValue: {} },
        { provide: ReservationsService, useValue: {} },
        { provide: MaintenanceGateService, useValue: { assertDeviceNotUnderMaintenance: vi.fn() } },
        { provide: ZctrlQueueService, useValue: {} },
        ...[LifecycleService, DeprovisionOperation, DeviceTokensService, DeviceLifecycleClaim].map(({ name }) => ({
          provide: `LoggerService${name}`,
          useValue: logger,
        })),
      ],
    }).compile();
    requests = moduleRef.get(HostPluginLifecycleRequests);
  }, 120_000);

  beforeEach(async () => {
    vi.clearAllMocks();
    claims.clear();
    const device = await prisma.device.create({
      data: {
        name: `it-${randomUUID()}`,
        role: DeviceRole.Server,
        status: DeviceStatus.ACTIVE,
        zoneId,
        supplierId: orgId,
        server: { create: {} },
      },
      include: { server: true },
    });
    deviceId = device.id;
    serverId = device.server!.id;
  });

  afterAll(async () => {
    ActiveRecordRegistry.configureForTest(null, null);
    await prisma?.$disconnect();
    await database?.drop();
  }, 60_000);

  describe('refuses with 409 and no side effect', () => {
    it('when another rental of the same customer is active', async () => {
      const ended = await startRental();
      await endRental(ended);
      const active = await startRental();

      await expect(endRequest(ended)).rejects.toBeInstanceOf(ConflictException);

      expect(await state()).toEqual(untouched(active));
      expectNoSideEffect();
    });

    it('when another customer now rents the server', async () => {
      const ended = await startRental();
      await endRental(ended);
      const active = await startRental(otherOrgId);

      await expect(endRequest(ended)).rejects.toBeInstanceOf(ConflictException);

      expect(await state()).toEqual(untouched(active));
      expectNoSideEffect();
    });

    it('when a rental was expected and none is active', async () => {
      const ended = await startRental();
      await endRental(ended);

      await expect(endRequest(ended)).rejects.toBeInstanceOf(ConflictException);

      expect(await state()).toEqual(untouched(null));
      expectNoSideEffect();
    });

    it('when no rental was expected and one is active', async () => {
      const active = await startRental();

      await expect(wipeRequest(null)).rejects.toBeInstanceOf(ConflictException);

      expect(await state()).toEqual(untouched(active));
      expectNoSideEffect();
    });

    it('when the rental is replaced after the request arrived and before the check', async () => {
      const seen = await startRental();
      let active = '';
      afterClaim(async () => {
        await endRental(seen);
        active = await startRental();
      });

      await expect(endRequest(seen)).rejects.toBeInstanceOf(ConflictException);

      expect(await state()).toEqual(untouched(active));
      expectNoSideEffect();
    });

    it('when a rental starts after a wipe request arrived and before the check', async () => {
      let active = '';
      afterClaim(async () => {
        active = await startRental();
      });

      await expect(wipeRequest(null)).rejects.toBeInstanceOf(ConflictException);

      expect(await state()).toEqual(untouched(active));
      expectNoSideEffect();
    });

    it('frees the device again', async () => {
      await startRental();
      await expect(wipeRequest(null)).rejects.toBeInstanceOf(ConflictException);

      expect(claims.size).toBe(0);
    });
  });

  it('does not wait for a held device: it refuses at once, before it reads the rental', async () => {
    const active = await startRental();
    claims.set(deviceLifecycleClaim(deviceId), 'another-request');

    await expect(endRequest(active)).rejects.toThrow('Another lifecycle request for this server');

    expect(await state()).toEqual(untouched(active));
    expectNoSideEffect();
  });

  it('refuses the wrong customer of the expected rental with 404 and no side effect', async () => {
    const active = await startRental();

    await expect(endRequest(active, otherOrgId)).rejects.toBeInstanceOf(NotFoundException);

    expect(await state()).toEqual(untouched(active));
    expectNoSideEffect();
  });

  describe('goes ahead', () => {
    it.each(['expected', 'omitted'])('and ends the active rental when it is %s', async (mode) => {
      const active = await startRental();

      const job = await endRequest(mode === 'expected' ? active : undefined);

      expect(job).toMatchObject({ jobType: JobType.Deprovision, phase: LifecycleJobPhase.DISPATCHED });
      expect(await state()).toEqual({ jobs: 1, open: [], activeTokens: 0 });
      expect(await prisma.lifecycleJob.findUniqueOrThrow({ where: { id: job.jobId } })).toMatchObject({
        deploymentId: active,
        organizationId: orgId,
      });
      expect(clusterNetwork.detach).toHaveBeenCalledOnce();
      expect(zctrlDeprovision.deprovisionDevice).toHaveBeenCalledExactlyOnceWith(deviceId, job.jobId);
    });

    it.each([null, undefined])('and wipes a server without a rental when %s was expected', async (expected) => {
      const job = await wipeRequest(expected);

      expect(job).toMatchObject({ jobType: JobType.Deprovision, phase: LifecycleJobPhase.DISPATCHED });
      expect(zctrlDeprovision.deprovisionDevice).toHaveBeenCalledExactlyOnceWith(deviceId, job.jobId);
      expect(clusterNetwork.detach).not.toHaveBeenCalled();
    });
  });

  describe('without an expected rental keeps its answers', () => {
    it('404 when there is no rental to end', async () => {
      await expect(endRequest()).rejects.toMatchObject({ status: 404 });
      expect(redis.set).not.toHaveBeenCalled();
    });

    it('400 when a server to wipe has a rental', async () => {
      const active = await startRental();

      await expect(wipeRequest()).rejects.toMatchObject({ status: 400 });
      expect(redis.set).not.toHaveBeenCalled();
      expect(await state()).toEqual(untouched(active));
    });
  });
});
