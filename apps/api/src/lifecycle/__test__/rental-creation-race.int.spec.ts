// Proves on a real Postgres that a wipe-only request never ends a rental created around it, and that a late eviction
// leaves a newer renter alone. Doubles stand in for Redis and the zone controller queue; every guard is the real one.
import { PLUGIN_EVENT_BUS } from '@hydrahost/plugin-sdk';
import { getQueueToken } from '@nestjs/bullmq';
import { BadRequestException, ConflictException } from '@nestjs/common';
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
  InterruptibleClaimStatus,
  JobStatus,
  JobType,
  LayerKind,
  LayerSelectionType,
  LifecycleJobPhase,
  OrganizationMembershipRole,
  RequestSource,
  ServerLifecycleStatus,
  type PrismaClient,
} from '@repo/database';
import { LayerRecord } from '@repo/layers';
import { DeviceTelemetrySync, LIFECYCLE_SCHEDULED_QUEUE, LIFECYCLE_WATCHDOG_QUEUE } from '@repo/lifecycle';
import { createDeviceTelemetrySyncMock } from '@repo/lifecycle/testing';
import { randomUUID } from 'node:crypto';
import { createFreshDatabase, type FreshDatabase } from 'src/__test__/fresh-database';
import { ContextService } from 'src/common/context/context.service';
import { ConfigAtomWriter, REDIS_CLIENT } from 'src/common/redis';
import { deviceLifecycleClaim } from 'src/common/redis/redis-keys';
import { DeploymentProjectRecord } from 'src/deployments/deployment-project.record';
import { DeploymentRecord } from 'src/deployments/deployment.record';
import { DEPLOYMENTS_SERVICE } from 'src/deployments/deployments.tokens';
import { DeploymentsService } from 'src/deployments/services/deployments.service';
import { DeviceTokensService } from 'src/device-tokens/device-tokens.service';
import { RedisPubSubService } from 'src/events/redis-pubsub.service';
import { NotificationPublisherService } from 'src/notifications/notification-publisher.service';
import { HostPluginGateBus } from 'src/plugin-host/host-plugin-gate-bus';
import { PrismaClient as InjectedPrismaClient } from 'src/prisma/prisma.client';
import { ProvisionValidatorService } from 'src/provision/processors';
import { ReservationProvisioningService } from 'src/reservations/reservation-provisioning.service';
import { ReservationsService } from 'src/reservations/reservations.service';
import { SanitizationReportService } from 'src/sanitization-reports/sanitization-report.service';
import { seedPermissions } from 'src/scripts/rbac/permissions';
import { StackProvisioningService } from 'src/stack/stack-provisioning.service';
import { DeviceContextService } from 'src/zctrl/device-context.service';
import { DeviceRecordPublisher } from 'src/zctrl/device-record/device-record-publisher.service';
import { ZctrlCommissioningService } from 'src/zctrl/lifecycle/commissioning.service';
import { ZctrlDeprovisionService } from 'src/zctrl/lifecycle/deprovision.service';
import { LifecyclePreparationService } from 'src/zctrl/lifecycle/lifecycle-preparation.service';
import { ZctrlProvisionService } from 'src/zctrl/lifecycle/provision.service';
import { QualifyOrchestrationService } from 'src/zctrl/lifecycle/qualify-orchestration.service';
import { NetplanRedisWriterService } from 'src/zctrl/netplan/netplan-redis-writer.service';
import { ZctrlQueueService } from 'src/zctrl/queue/zctrl-queue.service';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClusterNetworkService } from '../cluster-network.service';
import { DeviceLifecycleClaim } from '../device-lifecycle-claim';
import { LifecycleInboundService } from '../inbound/lifecycle-inbound.service';
import { LifecycleRepository } from '../lifecycle.repository';
import { LifecycleService } from '../lifecycle.service';
import { MaintenanceGateService } from '../maintenance-gate.service';
import { DeprovisionOperation } from '../operations/deprovision.operation';
import { ProvisionDispatcher } from '../operations/provision-dispatch';
import { ProvisionOperation } from '../operations/provision.operation';

const OS_SLUG = 'ubuntu-24.04';
const MINUTES = 60_000;

describe('a rental created while a wipe-only request is accepted (integration, live DB)', () => {
  const orgId = randomUUID();
  const userId = randomUUID();
  const zoneId = randomUUID();
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const eventBus = { emit: vi.fn(), on: vi.fn(), off: vi.fn() };
  const gateBus = { runGate: vi.fn(), register: vi.fn(), markFailClosed: vi.fn() };
  const sanitizationReports = { persistPending: vi.fn() };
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
  const liveSagas: { saga: string; jobId: string }[] = [];
  const startSaga = (saga: string) => async (_deviceId: string, jobId: string) => {
    liveSagas.push({ saga, jobId });
  };
  let database: FreshDatabase;
  let prisma: PrismaClient;
  let lifecycle: LifecycleService;
  let inbound: LifecycleInboundService;
  let qualify: QualifyOrchestrationService;
  let stack: StackProvisioningService;
  let deviceId: string;
  let serverId: string;

  const osDiskGroup = {
    disk_group_name: 'os',
    disk_type: 'nvme',
    disks: [{ name: 'nvme0n1', wwn: 'wwn-1' }],
    capabilities: [],
    num_disks: 1,
    size_per_disk: 1,
  };
  const createServer = async (role: DeviceRole | null, lifecycleStatus: ServerLifecycleStatus) => {
    const device = await prisma.device.create({
      data: {
        name: `it-${randomUUID()}`,
        role,
        status: DeviceStatus.ACTIVE,
        zoneId,
        supplierId: orgId,
        server: {
          create: {
            lifecycleStatus,
            hourlyPrice: 1,
            storageLayouts: { configs: [osDiskGroup] },
          },
        },
      },
      include: { server: true },
    });
    deviceId = device.id;
    serverId = device.server!.id;
  };
  const parkTakeover = async () => {
    const claim = await prisma.interruptibleClaim.create({
      data: {
        deploymentName: 'takeover',
        status: InterruptibleClaimStatus.Pending,
        interruptAt: new Date(),
        serverId,
        organizationId: orgId,
        userId,
      },
    });
    const job = await prisma.lifecycleJob.create({
      data: {
        jobType: JobType.Provision,
        phase: LifecycleJobPhase.REQUESTED,
        deviceId,
        organizationId: orgId,
        performedBy: userId,
        source: RequestSource.UI,
        payload: {
          interruptible: true,
          interruptibleClaimId: claim.id,
          request: {
            deviceId,
            userId,
            organizationId: orgId,
            deploymentName: `takeover-${deviceId}`,
            operatingSystemSlug: OS_SLUG,
            sshKeyIds: [],
            diskLayouts: [],
            cloudInit: null,
            ipxeUrl: null,
            customizations: null,
            source: RequestSource.UI,
            isInterruptible: true,
          },
        },
      },
    });
    return { jobId: job.id, claimId: claim.id };
  };
  const createRental = (customer: string) =>
    prisma.deployment.create({
      data: {
        nickname: `${customer}-${deviceId}`,
        startDate: new Date(),
        type: DeploymentType.SELF_SERVICE,
        server: { connect: { id: serverId } },
        customer: { connect: { id: orgId } },
        deployer: { connect: { id: userId } },
      },
    });
  const issueToken = (deploymentId: string) =>
    prisma.deviceToken.create({
      data: {
        deviceId,
        deploymentId,
        context: DeviceTokenContext.DEPLOYMENT_OS,
        status: DeviceTokenStatus.ACTIVE,
        tokenHash: randomUUID(),
        displayId: `it-${randomUUID()}`,
      },
    });
  const scheduleEviction = (deploymentId: string, linkedJobId: string, interruptAt: Date) =>
    prisma.lifecycleJob.create({
      data: {
        jobType: JobType.Deprovision,
        phase: LifecycleJobPhase.SCHEDULED,
        deviceId,
        deploymentId,
        organizationId: orgId,
        performedBy: userId,
        source: RequestSource.UI,
        payload: { interruptible: true },
        scheduledAt: interruptAt,
        linkedJobId,
      },
    });
  const ageJob = (id: string, ageMs: number) =>
    prisma.lifecycleJob.update({ where: { id }, data: { updatedAt: new Date(Date.now() - ageMs) } });
  const tokenStatus = async (id: string) => (await prisma.deviceToken.findUniqueOrThrow({ where: { id } })).status;
  const requestWipe = () =>
    lifecycle.requestDeprovisionWithoutDeployment({ deviceId, userId, source: RequestSource.UI });
  const completeWipe = async () => {
    const wipe = liveSagas.find(({ saga }) => saga === 'deprovision');
    if (!wipe) throw new Error('no wipe reached the zone controller');
    liveSagas.splice(liveSagas.indexOf(wipe), 1);
    await inbound.applyJobCompleted({
      plan_id: wipe.jobId,
      device_id: deviceId,
      zone_prefix: zoneId,
      saga_name: 'deprovision',
      status: 'complete',
      timestamp: Date.now() / 1000,
    });
  };
  const duringRentalCreation = (action: () => Promise<unknown>) => {
    const findProject = DeploymentProjectRecord.findOrCreateDefaultUnscoped.bind(DeploymentProjectRecord);
    vi.spyOn(DeploymentProjectRecord, 'findOrCreateDefaultUnscoped').mockImplementationOnce(async (organizationId) => {
      await action();
      return findProject(organizationId);
    });
  };
  const commission = () => qualify.handleDiscoveryCompleteForCommission(deviceId, zoneId, randomUUID(), null);
  const provisionStackHost = () => stack.provisionAllocatedHost(serverId, [], orgId);
  const duringStackSetup = (action: () => Promise<unknown>) => {
    const findBySlug = LayerRecord.findBySlug.bind(LayerRecord);
    vi.spyOn(LayerRecord, 'findBySlug').mockImplementationOnce(async (slug) => {
      await action();
      return findBySlug(slug);
    });
  };
  const claimKey = () => deviceLifecycleClaim(deviceId);
  const jobPhase = async (id: string) => (await prisma.lifecycleJob.findUniqueOrThrow({ where: { id } })).phase;
  const claimStatus = async (id: string) => (await prisma.interruptibleClaim.findUnique({ where: { id } }))?.status;
  const serverStatus = async () =>
    (await prisma.server.findUniqueOrThrow({ where: { id: serverId } })).lifecycleStatus;
  const rentals = () =>
    prisma.deployment.findMany({ where: { serverId }, select: { nickname: true, endDate: true } });

  beforeAll(async () => {
    database = await createFreshDatabase('it_rental_creation_race');
    prisma = createPrismaClient({ connectionString: database.url });
    ActiveRecordRegistry.configureForTest(prisma, null);
    await seedPermissions(prisma);
    await prisma.organization.create({ data: { id: orgId, name: `it-${orgId}`, tenantType: 'SupplyCustomer' } });
    await prisma.user.create({ data: { id: userId, email: `it-${userId}@example.com` } });
    const owner = await prisma.organizationMemberRole.findFirstOrThrow({ where: { slug: 'owner', isSystem: true } });
    await prisma.member.create({
      data: { userId, organizationId: orgId, role: OrganizationMembershipRole.Owner, assignedRoleId: owner.id },
    });
    await prisma.zone.create({ data: { id: zoneId, name: `it-${zoneId}`, organizationId: orgId } });
    await prisma.layer.create({
      data: {
        slug: OS_SLUG,
        name: OS_SLUG,
        kind: LayerKind.BASE,
        layerGroup: { create: { slug: 'it-os', name: 'OS', selectionType: LayerSelectionType.SINGLE_SELECT } },
      },
    });

    const moduleRef = await Test.createTestingModule({
      providers: [
        LifecycleService,
        LifecycleInboundService,
        LifecycleRepository,
        DeviceLifecycleClaim,
        DeviceTokensService,
        DeprovisionOperation,
        ProvisionOperation,
        ProvisionDispatcher,
        ProvisionValidatorService,
        ReservationsService,
        ReservationProvisioningService,
        LifecyclePreparationService,
        ZctrlCommissioningService,
        QualifyOrchestrationService,
        StackProvisioningService,
        { provide: InjectedPrismaClient, useValue: prisma },
        { provide: REDIS_CLIENT, useValue: redis },
        { provide: PLUGIN_EVENT_BUS, useValue: eventBus },
        { provide: HostPluginGateBus, useValue: gateBus },
        { provide: DeviceTelemetrySync, useValue: createDeviceTelemetrySyncMock() },
        { provide: SanitizationReportService, useValue: sanitizationReports },
        { provide: ZctrlDeprovisionService, useValue: { deprovisionDevice: vi.fn(startSaga('deprovision')) } },
        { provide: ZctrlProvisionService, useValue: { provisionDevice: vi.fn(startSaga('provision')) } },
        { provide: ZctrlQueueService, useValue: { findLiveDeviceLockSaga: async () => liveSagas[0]?.saga ?? null } },
        { provide: DeviceContextService, useValue: { resolve: vi.fn(), getDeviceZoneId: async () => zoneId } },
        { provide: ClusterNetworkService, useValue: { attach: async () => ({ pendingReason: null }), detach: vi.fn() } },
        { provide: NotificationPublisherService, useValue: { clearHref: vi.fn().mockResolvedValue(undefined) } },
        {
          provide: ConfigService,
          useValue: {
            getOrThrow: () => 'it-pepper',
            get: (key: string) => (key === 'STACK_HOST_OS' ? OS_SLUG : undefined),
          },
        },
        { provide: MaintenanceGateService, useValue: { activeWindowMessage: async () => null } },
        { provide: ContextService, useValue: { deviceIdentity: undefined, identity: undefined } },
        { provide: ConfigAtomWriter, useValue: { delKey: vi.fn() } },
        { provide: NetplanRedisWriterService, useValue: { deleteDeploy: vi.fn() } },
        { provide: RedisPubSubService, useValue: { publish: vi.fn() } },
        {
          provide: DeviceRecordPublisher,
          useValue: { writeForDevice: async () => ({ written: true }), republishBestEffort: vi.fn() },
        },
        {
          provide: DEPLOYMENTS_SERVICE,
          useValue: {
            createDeployment: async (data: Parameters<typeof DeploymentRecord.createWithRelations>[0]) => {
              const project = await DeploymentProjectRecord.findOrCreateDefaultUnscoped(data.customerId);
              return DeploymentRecord.createWithRelations({ ...data, projectId: project.id });
            },
          },
        },
        { provide: DeploymentsService, useExisting: DEPLOYMENTS_SERVICE },
        { provide: getQueueToken(LIFECYCLE_SCHEDULED_QUEUE), useValue: { add: vi.fn() } },
        { provide: getQueueToken(LIFECYCLE_WATCHDOG_QUEUE), useValue: { add: vi.fn() } },
      ],
    })
      .useMocker((token) => (String(token).startsWith('LoggerService') ? logger : {}))
      .compile();
    lifecycle = moduleRef.get(LifecycleService);
    inbound = moduleRef.get(LifecycleInboundService);
    qualify = moduleRef.get(QualifyOrchestrationService);
    stack = moduleRef.get(StackProvisioningService);
  }, 120_000);

  beforeEach(() => {
    claims.clear();
    liveSagas.length = 0;
  });

  afterEach(() => {
    gateBus.runGate.mockReset();
    sanitizationReports.persistPending.mockReset();
    vi.clearAllMocks();
  });

  afterAll(async () => {
    ActiveRecordRegistry.configureForTest(null, null);
    await prisma?.$disconnect();
    await database?.drop();
  }, 60_000);

  it('creates no takeover rental when the wipe is accepted during the approval gate', async () => {
    await createServer(DeviceRole.Server, ServerLifecycleStatus.INVENTORY);
    const { jobId, claimId } = await parkTakeover();
    gateBus.runGate.mockImplementationOnce(async () => {
      await requestWipe();
    });

    await lifecycle.startLinkedProvision(jobId);
    await completeWipe();

    expect(await rentals()).toEqual([]);
    expect(await jobPhase(jobId)).toBe(LifecycleJobPhase.ABORTED);
    expect(await claimStatus(claimId)).toBeUndefined();
  });

  it('creates no qualify rental when the wipe is accepted before commissioning creates it', async () => {
    await createServer(null, ServerLifecycleStatus.FAILED);
    sanitizationReports.persistPending.mockImplementationOnce(async () => {
      await requestWipe();
    });

    await commission();
    await completeWipe();

    expect(await rentals()).toEqual([]);
  });

  it('starts a takeover with no claim held during the gates or after it dispatches', async () => {
    await createServer(DeviceRole.Server, ServerLifecycleStatus.INVENTORY);
    const { jobId, claimId } = await parkTakeover();
    const heldDuringGate: number[] = [];
    gateBus.runGate.mockImplementation(async () => void heldDuringGate.push(claims.size));

    await lifecycle.startLinkedProvision(jobId);

    expect(heldDuringGate).toEqual([0]);
    expect(claims.size).toBe(0);
    expect(await jobPhase(jobId)).toBe(LifecycleJobPhase.DISPATCHED);
    expect(await claimStatus(claimId)).toBe(InterruptibleClaimStatus.Complete);
    expect(await rentals()).toEqual([{ nickname: `takeover-${deviceId}`, endDate: null }]);
  });

  it('starts a takeover while the saga that reported the finished eviction is still live', async () => {
    await createServer(DeviceRole.Server, ServerLifecycleStatus.INVENTORY);
    const { jobId } = await parkTakeover();
    liveSagas.push({ saga: 'deprovision', jobId: randomUUID() });

    await lifecycle.startLinkedProvision(jobId);

    expect(await jobPhase(jobId)).toBe(LifecycleJobPhase.DISPATCHED);
  });

  it('refuses a wipe that arrives while the takeover rental is created and after it exists', async () => {
    await createServer(DeviceRole.Server, ServerLifecycleStatus.INVENTORY);
    const { jobId } = await parkTakeover();
    duringRentalCreation(() => expect(requestWipe()).rejects.toBeInstanceOf(ConflictException));

    await lifecycle.startLinkedProvision(jobId);

    await expect(requestWipe()).rejects.toBeInstanceOf(BadRequestException);
    expect(await rentals()).toEqual([{ nickname: `takeover-${deviceId}`, endDate: null }]);
    expect(await serverStatus()).toBe(ServerLifecycleStatus.PROVISIONING);
  });

  it('retries a takeover that met a claim taken during a slow gate, and leaves that claim to its owner', async () => {
    await createServer(DeviceRole.Server, ServerLifecycleStatus.INVENTORY);
    const { jobId, claimId } = await parkTakeover();
    gateBus.runGate.mockImplementationOnce(async () => void claims.set(claimKey(), 'another-request'));

    await expect(lifecycle.startLinkedProvision(jobId)).rejects.toBeInstanceOf(ConflictException);

    expect(claims.get(claimKey())).toBe('another-request');
    expect(await jobPhase(jobId)).toBe(LifecycleJobPhase.REQUESTED);
    expect(await claimStatus(claimId)).toBe(InterruptibleClaimStatus.Pending);
    expect(await rentals()).toEqual([]);

    claims.clear();
    await lifecycle.startLinkedProvision(jobId, { finalAttempt: true });

    expect(await jobPhase(jobId)).toBe(LifecycleJobPhase.DISPATCHED);
    expect(await claimStatus(claimId)).toBe(InterruptibleClaimStatus.Complete);
  });

  it('frees the server for the next takeover when the final attempt still meets the claim', async () => {
    await createServer(DeviceRole.Server, ServerLifecycleStatus.INVENTORY);
    const { jobId, claimId } = await parkTakeover();
    claims.set(claimKey(), 'another-request');

    await lifecycle.startLinkedProvision(jobId, { finalAttempt: true });

    expect(await jobPhase(jobId)).toBe(LifecycleJobPhase.ABORTED);
    expect(await claimStatus(claimId)).toBeUndefined();
    expect(await rentals()).toEqual([]);

    claims.clear();
    const next = await parkTakeover();
    await lifecycle.startLinkedProvision(next.jobId);
    expect(await jobPhase(next.jobId)).toBe(LifecycleJobPhase.DISPATCHED);
  });

  it('refuses a takeover while a wipe job is open, even when the server still reads as free', async () => {
    await createServer(DeviceRole.Server, ServerLifecycleStatus.INVENTORY);
    const { jobId } = await parkTakeover();
    await prisma.lifecycleJob.create({
      data: {
        jobType: JobType.Deprovision,
        phase: LifecycleJobPhase.REQUESTED,
        deviceId,
        source: RequestSource.UI,
        payload: {},
      },
    });

    await expect(lifecycle.startLinkedProvision(jobId)).rejects.toBeInstanceOf(ConflictException);

    expect(claims.size).toBe(0);
    expect(await jobPhase(jobId)).toBe(LifecycleJobPhase.REQUESTED);
    expect(await rentals()).toEqual([]);
  });

  it.each([
    [InterruptibleClaimStatus.Pending, undefined],
    [InterruptibleClaimStatus.Complete, InterruptibleClaimStatus.Complete],
  ])('settles a %s takeover claim when its job is swept, cancelled or failed by the zone controller', async (status, expected) => {
    const sweep = async (jobId: string) => {
      await prisma.lifecycleJob.update({ where: { id: jobId }, data: { updatedAt: new Date(Date.now() - 3_600_000) } });
      await inbound.sweepStuckJobs();
    };
    const cancel = async (jobId: string) => void (await inbound.recordPlanCancelled(jobId, 'cancelled by operator'));
    const failSaga = async (jobId: string) => {
      await prisma.lifecycleJob.update({ where: { id: jobId }, data: { phase: LifecycleJobPhase.DISPATCHED } });
      await inbound.applyJobCompleted({
        plan_id: jobId,
        device_id: deviceId,
        zone_prefix: zoneId,
        saga_name: 'provision',
        status: 'failed',
        timestamp: Date.now() / 1000,
      });
    };
    for (const { end, phase } of [
      { end: sweep, phase: LifecycleJobPhase.ABORTED },
      { end: cancel, phase: LifecycleJobPhase.ABORTED },
      { end: failSaga, phase: LifecycleJobPhase.FAILED },
    ]) {
      await createServer(DeviceRole.Server, ServerLifecycleStatus.INVENTORY);
      const { jobId, claimId } = await parkTakeover();
      await prisma.interruptibleClaim.update({ where: { id: claimId }, data: { status } });

      await end(jobId);

      expect(await jobPhase(jobId)).toBe(phase);
      expect(await claimStatus(claimId)).toBe(expected);
    }
  });

  it('commissions a server while the saga that reported its discovery is still live', async () => {
    await createServer(null, ServerLifecycleStatus.FAILED);
    liveSagas.push({ saga: 'commission', jobId: randomUUID() });

    await commission();

    expect(claims.size).toBe(0);
    expect(await serverStatus()).toBe(ServerLifecycleStatus.PROVISIONING);
    expect(liveSagas.map(({ saga }) => saga)).toEqual(['commission', 'provision']);
    expect(await rentals()).toEqual([{ nickname: expect.stringContaining('qualify-'), endDate: null }]);
  });

  it('refuses a wipe that arrives while the qualify rental is created and after it exists', async () => {
    await createServer(null, ServerLifecycleStatus.FAILED);
    duringRentalCreation(() => expect(requestWipe()).rejects.toBeInstanceOf(ConflictException));

    await commission();

    await expect(requestWipe()).rejects.toBeInstanceOf(BadRequestException);
    expect(await rentals()).toEqual([{ nickname: expect.stringContaining('qualify-'), endDate: null }]);
  });

  it('waits for a held claim, then commissions without marking the server failed', async () => {
    await createServer(null, ServerLifecycleStatus.FAILED);
    claims.set(claimKey(), 'another-request');
    const release = setTimeout(() => claims.clear(), 1_500);

    await commission();

    clearTimeout(release);
    expect(await serverStatus()).toBe(ServerLifecycleStatus.PROVISIONING);
    expect(await rentals()).toHaveLength(1);
  });

  it('leaves a commissioning server to the wipe that took it first', async () => {
    await createServer(null, ServerLifecycleStatus.FAILED);
    sanitizationReports.persistPending.mockImplementationOnce(async () => void (await requestWipe()));

    await commission();

    expect(await serverStatus()).toBe(ServerLifecycleStatus.DEPROVISIONING);
    expect(await rentals()).toEqual([]);
    expect(claims.size).toBe(0);
  });

  it('creates no stack rental when the wipe is accepted before the stack creates it', async () => {
    await createServer(DeviceRole.Server, ServerLifecycleStatus.INVENTORY);
    duringStackSetup(requestWipe);

    await provisionStackHost();
    await completeWipe();

    expect(await rentals()).toEqual([]);
    expect(await prisma.job.findMany({ where: { deviceId }, select: { status: true, error: true } })).toEqual([
      { status: JobStatus.Failed, error: `Device ${deviceId} has a deprovision in progress` },
    ]);
    expect(await serverStatus()).toBe(ServerLifecycleStatus.INVENTORY);
    expect(claims.size).toBe(0);
  });

  it('refuses a wipe that arrives while the stack rental is created and after it exists', async () => {
    await createServer(DeviceRole.Server, ServerLifecycleStatus.INVENTORY);
    duringRentalCreation(() => expect(requestWipe()).rejects.toBeInstanceOf(ConflictException));

    await provisionStackHost();

    await expect(requestWipe()).rejects.toBeInstanceOf(BadRequestException);
    expect(claims.size).toBe(0);
    expect(liveSagas.map(({ saga }) => saga)).toEqual(['provision']);
    expect(await rentals()).toEqual([{ nickname: `stack-${serverId.slice(0, 8)}`, endDate: null }]);
  });

  it('leaves the token of a newer renter active when an eviction runs after its own rental ended', async () => {
    await createServer(DeviceRole.Server, ServerLifecycleStatus.PROVISIONED);
    const outgoing = await createRental('outgoing');
    const outgoingToken = await issueToken(outgoing.id);
    const takeover = await parkTakeover();
    const eviction = await scheduleEviction(outgoing.id, takeover.jobId, new Date());

    await lifecycle.requestDeprovision({ deviceId, userId, organizationId: orgId, source: RequestSource.UI });
    await completeWipe();
    expect(await tokenStatus(outgoingToken.id)).toBe(DeviceTokenStatus.REVOKED);

    const newer = await createRental('newer');
    const newerToken = await issueToken(newer.id);
    await prisma.server.update({
      where: { id: serverId },
      data: { lifecycleStatus: ServerLifecycleStatus.PROVISIONED },
    });

    await lifecycle.resumeScheduled(eviction.id);

    expect(await tokenStatus(newerToken.id)).toBe(DeviceTokenStatus.ACTIVE);
    expect((await prisma.deployment.findUniqueOrThrow({ where: { id: newer.id } })).endDate).toBeNull();
    expect(await serverStatus()).toBe(ServerLifecycleStatus.PROVISIONED);
    expect(liveSagas).toEqual([]);
    expect(await jobPhase(eviction.id)).toBe(LifecycleJobPhase.FAILED);
    expect(await jobPhase(takeover.jobId)).toBe(LifecycleJobPhase.ABORTED);
    expect(await claimStatus(takeover.claimId)).toBeUndefined();
  });

  it('keeps a takeover and its claim through a long notice and a long wipe, then starts it', async () => {
    await createServer(DeviceRole.Server, ServerLifecycleStatus.PROVISIONED);
    const outgoing = await createRental('outgoing');
    const outgoingToken = await issueToken(outgoing.id);
    const { jobId, claimId } = await parkTakeover();
    const eviction = await scheduleEviction(outgoing.id, jobId, new Date(Date.now() + 4 * MINUTES));
    await ageJob(jobId, 16 * MINUTES);

    await inbound.sweepStuckJobs();
    expect(await jobPhase(jobId)).toBe(LifecycleJobPhase.REQUESTED);
    expect(await claimStatus(claimId)).toBe(InterruptibleClaimStatus.Pending);

    await lifecycle.resumeScheduled(eviction.id);
    expect(await jobPhase(eviction.id)).toBe(LifecycleJobPhase.DISPATCHED);
    expect(await tokenStatus(outgoingToken.id)).toBe(DeviceTokenStatus.REVOKED);
    await inbound.sweepStuckJobs();
    expect(await jobPhase(jobId)).toBe(LifecycleJobPhase.REQUESTED);

    await completeWipe();
    await inbound.sweepStuckJobs();
    expect(await jobPhase(jobId)).toBe(LifecycleJobPhase.REQUESTED);
    liveSagas.length = 0;
    await lifecycle.startLinkedProvision(jobId);

    expect(await jobPhase(jobId)).toBe(LifecycleJobPhase.DISPATCHED);
    expect(await claimStatus(claimId)).toBe(InterruptibleClaimStatus.Complete);
  });

  it('aborts a takeover that never started within 15 minutes after its eviction ended', async () => {
    await createServer(DeviceRole.Server, ServerLifecycleStatus.INVENTORY);
    const outgoing = await createRental('outgoing');
    const { jobId, claimId } = await parkTakeover();
    const eviction = await scheduleEviction(outgoing.id, jobId, new Date());
    await prisma.lifecycleJob.update({ where: { id: eviction.id }, data: { phase: LifecycleJobPhase.COMPLETED } });
    await ageJob(eviction.id, 16 * MINUTES);
    await ageJob(jobId, 60 * MINUTES);

    await inbound.sweepStuckJobs();

    expect(await jobPhase(jobId)).toBe(LifecycleJobPhase.ABORTED);
    expect(await claimStatus(claimId)).toBeUndefined();
  });
});
