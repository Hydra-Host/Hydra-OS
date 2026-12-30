import { LifecycleGateDeferral, LifecycleGateRejection, PLUGIN_EVENT_BUS } from '@hydrahost/plugin-sdk';
import { getQueueToken } from '@nestjs/bullmq';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ActiveRecordRegistry, DEPLOYMENT_NICKNAME_CONFLICT_MESSAGE } from '@repo/active-record';
import { MAINTENANCE_GATED_JOB_TYPES } from '@repo/api-client';
import {
  BillingFrequency,
  DeviceTokenRevocationReason,
  JobType,
  LifecycleJobPhase,
  RequestSource,
  ZoneNetworkType,
} from '@repo/database';
import { TRANSITIONAL_SERVER_POWER_STATUSES } from '@repo/device-domain';
import {
  LIFECYCLE_SCHEDULED_QUEUE,
  LIFECYCLE_WATCHDOG_QUEUE,
  LifecycleJobRecord,
  POWER_WATCHDOG_JOB,
  START_LINKED_PROVISION_JOB,
} from '@repo/lifecycle';
import { ContractType, reservedRollingOnlyRejectionMessage } from '@repo/utils';
import { DeploymentRecord } from 'src/deployments/deployment.record';
import { DeviceTokensService } from 'src/device-tokens/device-tokens.service';
import { NotificationPublisherService } from 'src/notifications/notification-publisher.service';
import { HOST_CONTRACT_REGISTRY } from 'src/plugin-host/host-contract-registry';
import { AttributedGateDeferral, GateUnavailableError, HostPluginGateBus } from 'src/plugin-host/host-plugin-gate-bus';
import { PrismaClient } from 'src/prisma/prisma.client';
import { ReservationRecord } from 'src/reservations/reservation.record';
import { ReservationsService } from 'src/reservations/reservations.service';
import { DeviceContextService } from 'src/zctrl/device-context.service';
import { DeviceRecordPublisher } from 'src/zctrl/device-record/device-record-publisher.service';
import { ZctrlQueueService } from 'src/zctrl/queue/zctrl-queue.service';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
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

function makeMockClient() {
  let row: Record<string, unknown> = {};
  let nextJobId = 0;
  return {
    lifecycleJob: {
      create: vi.fn((args: { data: Record<string, unknown> }) => {
        row = {
          id: `job-${++nextJobId}`,
          deploymentId: null,
          scheduledAt: null,
          dispatchedAt: null,
          phoneHomeDeadline: null,
          linkedJobId: null,
          deferredBy: null,
          error: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...args.data,
        };
        return row;
      }),
      update: vi.fn((args: { data: Record<string, unknown> }) => {
        row = { ...row, ...args.data, updatedAt: new Date() };
        return row;
      }),
      updateMany: vi.fn((args: { data: Record<string, unknown> }) => {
        row = { ...row, ...args.data, updatedAt: new Date() };
        return { count: 1 };
      }),
      findFirst: vi.fn().mockResolvedValue(null),
    },
    interruptibleClaim: {
      create: vi.fn().mockResolvedValue({ id: 'claim-1' }),
      update: vi.fn().mockResolvedValue({ id: 'claim-1' }),
      delete: vi.fn().mockResolvedValue({ id: 'claim-1' }),
      deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    adminLifecycleRequest: {
      create: vi.fn().mockResolvedValue({ id: 'request-1' }),
    },
    server: {
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
  };
}

function makeDeviceClaim() {
  const held = new Map<string, string>();
  let issued = 0;
  const take = async (deviceId: string) => {
    if (held.has(deviceId)) return null;
    const token = `claim-${++issued}`;
    held.set(deviceId, token);
    return token;
  };
  return {
    acquire: vi.fn(take),
    acquireWithin: vi.fn(take),
    release: vi.fn(async (deviceId: string, token: string) => {
      if (held.get(deviceId) === token) held.delete(deviceId);
    }),
  };
}

describe('LifecycleService', () => {
  const eventBus = { emit: vi.fn(), on: vi.fn(), off: vi.fn() };
  const gateBus = { runGate: vi.fn().mockResolvedValue(undefined), register: vi.fn(), markFailClosed: vi.fn() };
  const rebootOperation = { dispatch: vi.fn().mockResolvedValue(undefined) };
  const powerControlOperation = { dispatch: vi.fn().mockResolvedValue(undefined) };
  const deprovisionOperation = {
    assembleContext: vi.fn().mockResolvedValue({ deploymentId: 'dep-1' }),
    dispatch: vi.fn().mockResolvedValue(undefined),
    dispatchWithoutDeployment: vi.fn().mockResolvedValue(undefined),
    assertDispatchable: vi.fn().mockResolvedValue(undefined),
  };
  const reprovisionOperation = {
    assembleContext: vi
      .fn()
      .mockResolvedValue({ baseLayerId: 'layer-1', organizationId: 'org-1', deploymentId: 'dep-1', pubkeys: ['k'] }),
    dispatch: vi.fn().mockResolvedValue(undefined),
  };
  const provisionOperation = {
    assembleContext: vi
      .fn()
      .mockResolvedValue({ baseLayerId: 'layer-1', pubkeys: ['k'], supplierOrganizationId: 'supplier-org-1' }),
    assembleContextForReplay: vi
      .fn()
      .mockResolvedValue({ baseLayerId: 'layer-1', pubkeys: ['k'], supplierOrganizationId: 'supplier-org-1' }),
    assembleContextForResume: vi.fn().mockResolvedValue({ pubkeys: ['k'] }),
    createReservation: vi.fn().mockResolvedValue('res-1'),
    createDeployment: vi.fn().mockResolvedValue('dep-1'),
    acceptInvite: vi.fn().mockResolvedValue(undefined),
    resolveProvisionInviteFlags: vi.fn().mockResolvedValue({ fromInvite: false, manualBilling: false }),
    isKnownAccount: vi.fn().mockResolvedValue(false),
    billedLineForDeployment: vi.fn().mockResolvedValue({
      billingFrequency: BillingFrequency.WEEKLY,
      reservationPrice: 16_800,
      deviceName: 'box-1',
      deviceClass: 'H100',
      supplierOrganizationId: 'supplier-org-1',
    }),
    publish: vi.fn().mockResolvedValue(undefined),
  };
  const reservationsService = { endReservation: vi.fn().mockResolvedValue(undefined) };
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const clusterNetwork = {
    attach: vi.fn().mockResolvedValue({ pendingReason: null }),
    detach: vi.fn().mockResolvedValue(undefined),
  };
  const maintenanceGate = {
    assertDeviceNotUnderMaintenance: vi.fn().mockResolvedValue(undefined),
    activeWindowMessage: vi.fn<(deviceId: string) => Promise<string | null>>().mockResolvedValue(null),
  };
  const zctrlQueue = { findLiveDeviceLockSaga: vi.fn() };
  const deviceContext = { getDeviceZoneId: vi.fn() };
  const tx = { tx: true };
  const deviceTokens = {
    runWithDeploymentTokenRevocation: vi.fn(),
  };
  const notifications = { clearHref: vi.fn().mockResolvedValue(undefined) };
  const deviceRecordPublisher = { writeForDevice: vi.fn() };
  const scheduledQueue = { add: vi.fn().mockResolvedValue({ id: 'bull-1' }) };
  const watchdogQueue = { add: vi.fn().mockResolvedValue({ id: 'bull-2' }) };

  let service: LifecycleService;
  let client: ReturnType<typeof makeMockClient>;
  let deviceClaim: ReturnType<typeof makeDeviceClaim>;

  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.spyOn(DeploymentRecord, 'assertNicknameAvailable').mockResolvedValue(undefined);
    gateBus.runGate.mockResolvedValue(undefined);
    deprovisionOperation.assembleContext.mockResolvedValue({ deploymentId: 'dep-1' });
    reprovisionOperation.assembleContext.mockResolvedValue({
      baseLayerId: 'layer-1',
      organizationId: 'org-1',
      deploymentId: 'dep-1',
      pubkeys: ['k'],
    });
    provisionOperation.assembleContext.mockResolvedValue({
      baseLayerId: 'layer-1',
      pubkeys: ['k'],
      supplierOrganizationId: 'supplier-org-1',
    });
    provisionOperation.assembleContextForReplay.mockResolvedValue({
      baseLayerId: 'layer-1',
      pubkeys: ['k'],
      supplierOrganizationId: 'supplier-org-1',
    });
    provisionOperation.assembleContextForResume.mockResolvedValue({ pubkeys: ['k'] });
    provisionOperation.createReservation.mockResolvedValue('res-1');
    provisionOperation.createDeployment.mockResolvedValue('dep-1');
    provisionOperation.resolveProvisionInviteFlags.mockResolvedValue({ fromInvite: false, manualBilling: false });
    provisionOperation.isKnownAccount.mockResolvedValue(false);
    provisionOperation.billedLineForDeployment.mockResolvedValue({
      billingFrequency: BillingFrequency.WEEKLY,
      reservationPrice: 16_800,
      deviceName: 'box-1',
      deviceClass: 'H100',
      supplierOrganizationId: 'supplier-org-1',
    });
    reservationsService.endReservation.mockResolvedValue(undefined);
    maintenanceGate.assertDeviceNotUnderMaintenance.mockResolvedValue(undefined);
    maintenanceGate.activeWindowMessage.mockResolvedValue(null);
    zctrlQueue.findLiveDeviceLockSaga.mockResolvedValue(null);
    deviceContext.getDeviceZoneId.mockResolvedValue(null);
    deviceTokens.runWithDeploymentTokenRevocation.mockImplementation(
      async (_args: unknown, action: (t: unknown) => Promise<unknown>) => action(tx),
    );
    deviceRecordPublisher.writeForDevice.mockResolvedValue({ written: true });
    client = makeMockClient();
    deviceClaim = makeDeviceClaim();
    ActiveRecordRegistry.configureForTest(client, null);
    const moduleRef = await Test.createTestingModule({
      providers: [
        LifecycleService,
        { provide: PLUGIN_EVENT_BUS, useValue: eventBus },
        { provide: HostPluginGateBus, useValue: gateBus },
        { provide: RebootOperation, useValue: rebootOperation },
        { provide: PowerControlOperation, useValue: powerControlOperation },
        { provide: DeprovisionOperation, useValue: deprovisionOperation },
        { provide: ReprovisionOperation, useValue: reprovisionOperation },
        { provide: ProvisionOperation, useValue: provisionOperation },
        { provide: ReservationsService, useValue: reservationsService },
        { provide: ClusterNetworkService, useValue: clusterNetwork },
        { provide: MaintenanceGateService, useValue: maintenanceGate },
        { provide: ZctrlQueueService, useValue: zctrlQueue },
        { provide: DeviceContextService, useValue: deviceContext },
        { provide: DeviceLifecycleClaim, useValue: deviceClaim },
        { provide: DeviceTokensService, useValue: deviceTokens },
        { provide: NotificationPublisherService, useValue: notifications },
        { provide: DeviceRecordPublisher, useValue: deviceRecordPublisher },
        { provide: getQueueToken(LIFECYCLE_SCHEDULED_QUEUE), useValue: scheduledQueue },
        { provide: getQueueToken(LIFECYCLE_WATCHDOG_QUEUE), useValue: watchdogQueue },
        { provide: 'LoggerServiceLifecycleService', useValue: logger },
      ],
    }).compile();
    service = moduleRef.get(LifecycleService);
  });

  afterEach(() => {
    ActiveRecordRegistry.configureForTest(null, null);
  });

  it('reboot walks REQUESTED → AUTHORIZING → DISPATCHED, dispatches, then emits', async () => {
    const job = await service.requestReboot({
      deviceId: 'device-1',
      userId: 'user-1',
      organizationId: 'org-1',
      source: RequestSource.API,
    });

    expect(rebootOperation.dispatch).toHaveBeenCalledWith('device-1', 'job-1', undefined);
    expect(job.data.phase).toBe(LifecycleJobPhase.DISPATCHED);
    expect(eventBus.emit).toHaveBeenCalledWith(
      'lifecycle.dispatched',
      expect.objectContaining({ jobId: 'job-1', jobType: JobType.Reboot, deviceId: 'device-1', deploymentId: null }),
    );
  });

  it('a rescue reboot keeps its boot target on the job payload and hands it to dispatch', async () => {
    const rescue = { deploymentId: 'dep-1', layerId: 'layer-live', priorLayerId: null };

    const job = await service.requestReboot({
      deviceId: 'device-1',
      deploymentId: 'dep-1',
      userId: 'user-1',
      organizationId: 'org-1',
      source: RequestSource.UI,
      rescue,
    });

    expect(rebootOperation.dispatch).toHaveBeenCalledWith('device-1', 'job-1', rescue);
    expect(job.data.payload).toMatchObject({ rescue });
  });

  it('aborts a reboot whose prepare step fails, before anything is dispatched', async () => {
    await expect(
      service.requestReboot({
        deviceId: 'device-1',
        userId: 'user-1',
        organizationId: 'org-1',
        source: RequestSource.UI,
        prepare: () => Promise.reject(new Error('redis down')),
      }),
    ).rejects.toThrow('redis down');

    expect(rebootOperation.dispatch).not.toHaveBeenCalled();
    expect(client.lifecycleJob.update).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: { phase: LifecycleJobPhase.ABORTED, error: 'redis down' } }),
    );
    expect(eventBus.emit.mock.calls).toEqual([
      ['lifecycle.failed', expect.objectContaining({ jobId: 'job-1', aborted: true, error: 'redis down' })],
    ]);
  });

  it('power control picks PowerOn / PowerOff by operation and passes it to dispatch', async () => {
    await service.requestPowerControl({
      deviceId: 'd',
      userId: 'u',
      organizationId: 'o',
      source: RequestSource.UI,
      operation: 'on',
    });
    expect(powerControlOperation.dispatch).toHaveBeenCalledWith('d', 'job-1', 'on');
    expect(eventBus.emit).toHaveBeenCalledWith(
      'lifecycle.dispatched',
      expect.objectContaining({ jobType: JobType.PowerOn }),
    );
  });

  it('persists the deployment id on reboot and power jobs when supplied', async () => {
    await service.requestReboot({
      deviceId: 'device-1',
      deploymentId: 'dep-1',
      userId: 'user-1',
      organizationId: 'org-1',
      source: RequestSource.API,
    });
    expect(client.lifecycleJob.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ jobType: JobType.Reboot, deploymentId: 'dep-1' }) }),
    );
    expect(eventBus.emit).toHaveBeenCalledWith(
      'lifecycle.dispatched',
      expect.objectContaining({ jobType: JobType.Reboot, deploymentId: 'dep-1' }),
    );

    await service.requestPowerControl({
      deviceId: 'device-1',
      deploymentId: 'dep-1',
      userId: 'user-1',
      organizationId: 'org-1',
      source: RequestSource.API,
      operation: 'off',
    });
    expect(client.lifecycleJob.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ jobType: JobType.PowerOff, deploymentId: 'dep-1' }) }),
    );
    expect(eventBus.emit).toHaveBeenCalledWith(
      'lifecycle.dispatched',
      expect.objectContaining({ jobType: JobType.PowerOff, deploymentId: 'dep-1' }),
    );
  });

  it('arms the power watchdog when a power-family job dispatches', async () => {
    await service.requestReboot({
      deviceId: 'device-1',
      userId: 'user-1',
      organizationId: 'org-1',
      source: RequestSource.API,
    });
    expect(watchdogQueue.add).toHaveBeenCalledWith(
      POWER_WATCHDOG_JOB,
      { jobId: 'job-1' },
      expect.objectContaining({ jobId: 'job-1' }),
    );
  });

  it('does not arm the power watchdog when dispatch fails', async () => {
    rebootOperation.dispatch.mockRejectedValueOnce(new Error('zone controller pickup timeout'));
    await expect(
      service.requestReboot({
        deviceId: 'device-1',
        userId: 'user-1',
        organizationId: 'org-1',
        source: RequestSource.API,
      }),
    ).rejects.toThrow('zone controller pickup timeout');
    expect(watchdogQueue.add).not.toHaveBeenCalled();
  });

  it('resets the transitional powerStatus when a power-op enqueue fails', async () => {
    const error = new Error('zone controller enqueue failed');
    rebootOperation.dispatch.mockRejectedValueOnce(error);
    await expect(
      service.requestReboot({
        deviceId: 'device-1',
        userId: 'user-1',
        organizationId: 'org-1',
        source: RequestSource.API,
      }),
    ).rejects.toBe(error);
    expect(client.server.updateMany).toHaveBeenCalledWith({
      where: {
        deviceId: 'device-1',
        powerStatus: { in: [...TRANSITIONAL_SERVER_POWER_STATUSES] },
        device: { lastJobId: 'job-1' },
      },
      data: { powerStatus: null },
    });
  });

  it('resets the transitional powerStatus when a power-on enqueue fails', async () => {
    const error = new Error('power-on enqueue failed');
    powerControlOperation.dispatch.mockRejectedValueOnce(error);
    await expect(
      service.requestPowerControl({
        deviceId: 'device-1',
        userId: 'user-1',
        organizationId: 'org-1',
        source: RequestSource.API,
        operation: 'on',
      }),
    ).rejects.toBe(error);
    expect(client.server.updateMany).toHaveBeenCalledWith({
      where: {
        deviceId: 'device-1',
        powerStatus: { in: [...TRANSITIONAL_SERVER_POWER_STATUSES] },
        device: { lastJobId: 'job-1' },
      },
      data: { powerStatus: null },
    });
  });

  it('resets the transitional powerStatus when a power-off enqueue fails', async () => {
    const error = new Error('power-off enqueue failed');
    powerControlOperation.dispatch.mockRejectedValueOnce(error);
    await expect(
      service.requestPowerControl({
        deviceId: 'device-1',
        userId: 'user-1',
        organizationId: 'org-1',
        source: RequestSource.API,
        operation: 'off',
      }),
    ).rejects.toBe(error);
    expect(client.server.updateMany).toHaveBeenCalledWith({
      where: {
        deviceId: 'device-1',
        powerStatus: { in: [...TRANSITIONAL_SERVER_POWER_STATUSES] },
        device: { lastJobId: 'job-1' },
      },
      data: { powerStatus: null },
    });
  });

  it('does not reset powerStatus when a power-op fails before dispatch', async () => {
    client.lifecycleJob.update.mockImplementationOnce(() => {
      throw new Error('db save failed');
    });
    await expect(
      service.requestReboot({
        deviceId: 'device-1',
        userId: 'user-1',
        organizationId: 'org-1',
        source: RequestSource.API,
      }),
    ).rejects.toThrow('db save failed');
    expect(rebootOperation.dispatch).not.toHaveBeenCalled();
    expect(client.server.updateMany).not.toHaveBeenCalled();
  });

  it('fails the job and rethrows when dispatch throws, emitting only lifecycle.failed', async () => {
    rebootOperation.dispatch.mockRejectedValueOnce(new Error('zone controller pickup timeout'));
    await expect(
      service.requestReboot({
        deviceId: 'device-1',
        userId: 'user-1',
        organizationId: 'org-1',
        source: RequestSource.API,
      }),
    ).rejects.toThrow('zone controller pickup timeout');
    expect(eventBus.emit.mock.calls).toEqual([
      [
        'lifecycle.failed',
        expect.objectContaining({
          jobType: JobType.Reboot,
          aborted: false,
          reason: 'dispatch_failed',
          error: 'zone controller pickup timeout',
        }),
      ],
    ]);
  });

  it('reprovision assembles context and dispatches (no gate; reuses the reservation)', async () => {
    const reprovisionInput = {
      deviceId: 'device-1',
      userId: 'user-1',
      organizationId: 'org-1',
      deploymentName: 'my-box',
      operatingSystemSlug: 'ubuntu-22',
      sshKeyIds: ['key-1'],
      diskLayouts: [],
      cloudInit: null,
      ipxeUrl: null,
      customizations: null,
      source: RequestSource.API,
    };
    await service.requestReprovision(reprovisionInput);

    expect(reprovisionOperation.assembleContext).toHaveBeenCalled();
    expect(reprovisionOperation.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'org-1', baseLayerId: 'layer-1', pubkeys: ['k'], jobId: 'job-1' }),
    );
    expect(gateBus.runGate).not.toHaveBeenCalled();
    expect(eventBus.emit).toHaveBeenCalledWith(
      'lifecycle.dispatched',
      expect.objectContaining({ jobType: JobType.Reprovision, deploymentId: 'dep-1' }),
    );
    expect(client.lifecycleJob.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          deploymentId: 'dep-1',
          payload: expect.objectContaining({
            triggeredBy: 'user-1',
            source: RequestSource.API,
            request: expect.objectContaining({
              deviceId: 'device-1',
              operatingSystemSlug: 'ubuntu-22',
              deploymentName: 'my-box',
            }),
          }),
        }),
      }),
    );
  });

  it('reprovision records retriedBy as performedBy and keeps the retry audit fields in the payload', async () => {
    const reprovisionInput = {
      deviceId: 'device-1',
      userId: 'user-1',
      organizationId: 'org-1',
      deploymentName: 'my-box',
      operatingSystemSlug: 'ubuntu-22',
      sshKeyIds: ['key-1'],
      diskLayouts: [],
      cloudInit: null,
      ipxeUrl: null,
      customizations: null,
      source: RequestSource.UI,
    };
    await service.requestReprovision(reprovisionInput, {
      retriedFromJobId: 'old-job',
      retriedBy: 'operator-1',
      triggeredByEmail: 'op@hydrahost.test',
      retryReason: 'BMC hung',
    });

    expect(client.lifecycleJob.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          performedBy: 'operator-1',
          payload: expect.objectContaining({
            triggeredBy: 'operator-1',
            triggeredByEmail: 'op@hydrahost.test',
            source: RequestSource.UI,
            retriedFromJobId: 'old-job',
            retriedBy: 'operator-1',
            retryReason: 'BMC hung',
            request: expect.objectContaining({ userId: 'user-1' }),
          }),
        }),
      }),
    );
  });

  it('emits provision.failed when reprovision fails after the deployment row is updated', async () => {
    reprovisionOperation.dispatch.mockRejectedValueOnce(new Error('zone controller enqueue failed'));

    await expect(
      service.requestReprovision({
        deviceId: 'device-1',
        userId: 'user-1',
        organizationId: 'org-1',
        deploymentName: 'my-box',
        operatingSystemSlug: 'ubuntu-22',
        sshKeyIds: ['key-1'],
        diskLayouts: [],
        cloudInit: null,
        ipxeUrl: null,
        customizations: null,
        source: RequestSource.API,
      }),
    ).rejects.toThrow('zone controller enqueue failed');

    expect(eventBus.emit).toHaveBeenCalledWith(
      'provision.failed',
      expect.objectContaining({ jobId: 'job-1', deviceId: 'device-1', error: 'zone controller enqueue failed' }),
    );
    expect(eventBus.emit).not.toHaveBeenCalledWith('lifecycle.dispatched', expect.anything());
  });

  describe('requestProvisionAsOperator', () => {
    const input = {
      deviceId: 'device-1',
      userId: 'user-1',
      organizationId: 'org-1',
      deploymentName: 'my-box',
      operatingSystemSlug: 'ubuntu-22' as const,
      sshKeyIds: ['key-1'],
      diskLayouts: [],
      cloudInit: null,
      ipxeUrl: null,
      customizations: null,
      source: RequestSource.UI,
    };

    it('uses assembleContextForReplay (not assembleContext) and reaches DISPATCHED', async () => {
      const job = await service.requestProvisionAsOperator(input);

      expect(provisionOperation.assembleContextForReplay).toHaveBeenCalledWith(input);
      expect(provisionOperation.assembleContext).not.toHaveBeenCalled();
      expect(job.data.phase).toBe(LifecycleJobPhase.DISPATCHED);
      expect(eventBus.emit).toHaveBeenCalledWith(
        'lifecycle.dispatched',
        expect.objectContaining({ jobType: JobType.Provision }),
      );
    });

    it('records triggeredBy as the retrying operator and keeps request.userId as the original owner', async () => {
      await service.requestProvisionAsOperator(input, {
        retriedFromJobId: 'old-job',
        retriedBy: 'operator-1',
        triggeredByEmail: 'op@hydrahost.test',
        retryReason: 'BMC hung',
      });

      expect(client.lifecycleJob.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            performedBy: 'operator-1',
            payload: expect.objectContaining({
              triggeredBy: 'operator-1',
              triggeredByEmail: 'op@hydrahost.test',
              source: RequestSource.UI,
              retriedFromJobId: 'old-job',
              retriedBy: 'operator-1',
              retryReason: 'BMC hung',
              request: expect.objectContaining({ userId: 'user-1' }),
            }),
          }),
        }),
      );
    });

    it('aborts when assembleContextForReplay rejects (device/OS/SSH validation still runs)', async () => {
      provisionOperation.assembleContextForReplay.mockRejectedValueOnce(new NotFoundException('device gone'));
      await expect(service.requestProvisionAsOperator(input)).rejects.toThrow('device gone');
      expect(gateBus.runGate).not.toHaveBeenCalled();
      expect(provisionOperation.publish).not.toHaveBeenCalled();
    });

    it('aborts when the provision gate rejects', async () => {
      gateBus.runGate.mockRejectedValueOnce(new LifecycleGateRejection('payment declined'));
      await expect(service.requestProvisionAsOperator(input)).rejects.toBeInstanceOf(LifecycleGateRejection);
      expect(provisionOperation.createReservation).not.toHaveBeenCalled();
      expect(provisionOperation.createDeployment).not.toHaveBeenCalled();
      expect(provisionOperation.publish).not.toHaveBeenCalled();
    });
  });

  describe('requestProvision', () => {
    const input = {
      deviceId: 'device-1',
      userId: 'user-1',
      organizationId: 'org-1',
      deploymentName: 'my-box',
      operatingSystemSlug: 'ubuntu-22' as const,
      sshKeyIds: ['key-1'],
      diskLayouts: [],
      cloudInit: null,
      ipxeUrl: null,
      customizations: null,
      source: RequestSource.API,
    };

    it('rejects isInterruptible provisions at the engine choke point', async () => {
      await expect(service.requestProvision({ ...input, isInterruptible: true })).rejects.toMatchObject({
        response: { message: reservedRollingOnlyRejectionMessage(ContractType.INTERRUPTIBLE) },
      });
      expect(provisionOperation.assembleContext).not.toHaveBeenCalled();
      expect(provisionOperation.createReservation).not.toHaveBeenCalled();
    });

    it('rejects a duplicate deployment name before billing', async () => {
      vi.spyOn(DeploymentRecord, 'assertNicknameAvailable').mockRejectedValue(
        new ConflictException(DEPLOYMENT_NICKNAME_CONFLICT_MESSAGE),
      );
      await expect(service.requestProvision(input)).rejects.toThrow(DEPLOYMENT_NICKNAME_CONFLICT_MESSAGE);
      expect(provisionOperation.assembleContext).not.toHaveBeenCalled();
      expect(provisionOperation.createReservation).not.toHaveBeenCalled();
    });

    it('runs the authorize gate, then creates the reservation + deployment, then publishes and emits', async () => {
      const job = await service.requestProvision(input);

      expect(provisionOperation.assembleContext).toHaveBeenCalled();
      expect(gateBus.runGate).toHaveBeenCalledWith(
        'provision.authorize',
        {
          jobId: 'job-1',
          deviceId: 'device-1',
          deploymentId: '',
          organizationId: 'org-1',
          customerUserId: 'user-1',
          internalProvision: false,
          manualBilling: false,
          fromInvite: false,
          knownAccount: false,
          supplierOrganizationId: 'supplier-org-1',
        },
        { override: false },
      );
      expect(provisionOperation.createReservation).toHaveBeenCalledWith(input);
      expect(provisionOperation.createDeployment).toHaveBeenCalledWith(input, 'layer-1', 'res-1');
      expect(gateBus.runGate.mock.invocationCallOrder[0]).toBeLessThan(
        provisionOperation.createReservation.mock.invocationCallOrder[0],
      );
      expect(provisionOperation.publish).toHaveBeenCalledWith(input, 'dep-1', ['k'], 'job-1');
      expect(job.data.deploymentId).toBe('dep-1');
      expect(eventBus.emit).toHaveBeenCalledWith(
        'lifecycle.dispatched',
        expect.objectContaining({ jobType: JobType.Provision, deploymentId: 'dep-1' }),
      );
      expect(eventBus.emit).toHaveBeenCalledWith(
        'provision.started',
        expect.objectContaining({
          jobId: 'job-1',
          deviceId: 'device-1',
          deploymentId: 'dep-1',
          organizationId: 'org-1',
          internalProvision: false,
          manualBilling: false,
          billingFrequency: BillingFrequency.WEEKLY,
          reservationPrice: 16_800,
          deviceName: 'box-1',
          deviceClass: 'H100',
          supplierOrganizationId: 'supplier-org-1',
        }),
      );
    });

    it('threads reservation billingFrequency onto provision.started', async () => {
      provisionOperation.billedLineForDeployment.mockResolvedValueOnce({
        billingFrequency: BillingFrequency.MONTHLY,
        reservationPrice: 50_000,
        deviceName: 'box-1',
        deviceClass: 'H100',
        supplierOrganizationId: 'supplier-org-1',
      });

      await service.requestProvision(input);

      expect(provisionOperation.billedLineForDeployment).toHaveBeenCalledWith('dep-1');
      expect(eventBus.emit).toHaveBeenCalledWith(
        'provision.started',
        expect.objectContaining({
          billingFrequency: BillingFrequency.MONTHLY,
          reservationPrice: 50_000,
          deviceClass: 'H100',
        }),
      );
    });

    it('rejects an undispatchable device before any job, gate, reservation, deployment or publish', async () => {
      const ipmiError = new BadRequestException('Device device-1 has no IPv4 IPMI address on its management interface');
      provisionOperation.assembleContext.mockRejectedValueOnce(ipmiError);

      await expect(service.requestProvision(input)).rejects.toBe(ipmiError);
      expect(client.lifecycleJob.create).not.toHaveBeenCalled();
      expect(gateBus.runGate).not.toHaveBeenCalled();
      expect(provisionOperation.createReservation).not.toHaveBeenCalled();
      expect(provisionOperation.createDeployment).not.toHaveBeenCalled();
      expect(provisionOperation.publish).not.toHaveBeenCalled();
    });

    it('still emits provision.started when billed-line lookup fails after dispatch', async () => {
      provisionOperation.billedLineForDeployment.mockRejectedValueOnce(new Error('deployment missing'));

      const job = await service.requestProvision(input);

      expect(job.data.phase).toBe(LifecycleJobPhase.DISPATCHED);
      expect(logger.error).toHaveBeenCalledWith(
        'billedLineForDeployment failed for dep-1: deployment missing — emitting provision.started with identity fallbacks',
      );
      expect(eventBus.emit).toHaveBeenCalledWith(
        'lifecycle.dispatched',
        expect.objectContaining({ jobType: JobType.Provision, deploymentId: 'dep-1' }),
      );
      expect(eventBus.emit).toHaveBeenCalledWith(
        'provision.started',
        expect.objectContaining({
          jobId: 'job-1',
          deviceId: 'device-1',
          deploymentId: 'dep-1',
          billingFrequency: BillingFrequency.WEEKLY,
          reservationPrice: null,
          deviceName: 'device-1',
          deviceClass: 'server',
          supplierOrganizationId: null,
        }),
      );
    });

    it('threads internalProvision into the authorize gate payload (so plugins can skip customer gating for DCIM provisions)', async () => {
      await service.requestProvision({ ...input, internalProvision: true });

      expect(provisionOperation.resolveProvisionInviteFlags).not.toHaveBeenCalled();
      expect(provisionOperation.isKnownAccount).not.toHaveBeenCalled();
      expect(gateBus.runGate).toHaveBeenCalledWith(
        'provision.authorize',
        expect.objectContaining({
          internalProvision: true,
          manualBilling: false,
          fromInvite: false,
          knownAccount: false,
        }),
        { override: false },
      );
      expect(eventBus.emit).toHaveBeenCalledWith(
        'provision.started',
        expect.objectContaining({
          internalProvision: true,
          manualBilling: false,
          billingFrequency: BillingFrequency.WEEKLY,
        }),
      );
    });

    it('threads a missing device supplier onto the authorize gate payload', async () => {
      provisionOperation.assembleContext.mockResolvedValueOnce({
        baseLayerId: 'layer-1',
        pubkeys: ['k'],
        supplierOrganizationId: null,
      });

      await service.requestProvision(input);

      expect(gateBus.runGate).toHaveBeenCalledWith(
        'provision.authorize',
        expect.objectContaining({ supplierOrganizationId: null }),
        { override: false },
      );
    });

    it('threads manualBilling from the applicable invite into the authorize gate payload', async () => {
      provisionOperation.resolveProvisionInviteFlags.mockResolvedValueOnce({
        fromInvite: false,
        manualBilling: true,
      });

      await service.requestProvision(input);

      expect(provisionOperation.resolveProvisionInviteFlags).toHaveBeenCalledWith({
        deviceId: 'device-1',
        userId: 'user-1',
        organizationId: 'org-1',
      });
      expect(gateBus.runGate).toHaveBeenCalledWith(
        'provision.authorize',
        expect.objectContaining({ manualBilling: true }),
        { override: false },
      );
      expect(provisionOperation.createReservation).toHaveBeenCalledWith(input);
      expect(provisionOperation.createDeployment).toHaveBeenCalledWith(input, 'layer-1', 'res-1');
      expect(eventBus.emit).toHaveBeenCalledWith(
        'provision.started',
        expect.objectContaining({ manualBilling: true, internalProvision: false }),
      );
    });

    it('threads server-derived fromInvite and knownAccount into the authorize gate payload', async () => {
      provisionOperation.resolveProvisionInviteFlags.mockResolvedValueOnce({
        fromInvite: true,
        manualBilling: false,
      });
      provisionOperation.isKnownAccount.mockResolvedValueOnce(true);

      await service.requestProvision(input);

      expect(provisionOperation.resolveProvisionInviteFlags).toHaveBeenCalledWith({
        deviceId: 'device-1',
        userId: 'user-1',
        organizationId: 'org-1',
      });
      expect(provisionOperation.isKnownAccount).toHaveBeenCalledWith('org-1');
      expect(gateBus.runGate).toHaveBeenCalledWith(
        'provision.authorize',
        expect.objectContaining({ fromInvite: true, knownAccount: true }),
        { override: false },
      );
    });

    it('aborts after the gate when prepare (deployment creation) fails', async () => {
      provisionOperation.createDeployment.mockRejectedValueOnce(new Error('device taken'));
      await expect(service.requestProvision(input)).rejects.toThrow('device taken');
      expect(gateBus.runGate).toHaveBeenCalled();
      expect(provisionOperation.publish).not.toHaveBeenCalled();
      expect(eventBus.emit).not.toHaveBeenCalledWith('lifecycle.dispatched', expect.anything());
      expect(eventBus.emit).not.toHaveBeenCalledWith('provision.started', expect.anything());
    });

    it('aborts during authorize without creating a reservation when the first phase save fails', async () => {
      const client = makeMockClient();
      client.lifecycleJob.update.mockImplementationOnce(() => {
        throw new Error('db blip');
      });
      ActiveRecordRegistry.configureForTest(client, null);

      await expect(service.requestProvision(input)).rejects.toThrow('db blip');

      expect(gateBus.runGate).not.toHaveBeenCalled();
      expect(provisionOperation.createReservation).not.toHaveBeenCalled();
      expect(provisionOperation.createDeployment).not.toHaveBeenCalled();
      expect(provisionOperation.publish).not.toHaveBeenCalled();
      expect(eventBus.emit).not.toHaveBeenCalledWith('provision.failed', expect.anything());
      expect(eventBus.emit).not.toHaveBeenCalledWith('lifecycle.dispatched', expect.anything());
    });

    it('emits provision.failed when the zone-controller publish fails after the deployment is created', async () => {
      provisionOperation.publish.mockRejectedValueOnce(new Error('zone controller enqueue failed'));

      await expect(service.requestProvision(input)).rejects.toThrow('zone controller enqueue failed');

      expect(clusterNetwork.detach).toHaveBeenCalledTimes(1);
      expect(clusterNetwork.detach).toHaveBeenCalledWith('dep-1', 'device-1');
      expect(eventBus.emit).toHaveBeenCalledWith(
        'provision.failed',
        expect.objectContaining({ jobId: 'job-1', deploymentId: 'dep-1', error: 'zone controller enqueue failed' }),
      );
      expect(eventBus.emit).not.toHaveBeenCalledWith('lifecycle.dispatched', expect.anything());
    });

    function failFirstJobSaveAfterAttach(): void {
      const client = makeMockClient();
      const update = client.lifecycleJob.update.getMockImplementation();
      let failed = false;
      client.lifecycleJob.update.mockImplementation((args: { data: Record<string, unknown> }) => {
        if (!failed && clusterNetwork.attach.mock.calls.length > 0) {
          failed = true;
          throw new Error('db blip');
        }
        return update?.(args);
      });
      ActiveRecordRegistry.configureForTest(client, null);
    }

    it('releases the cluster network when the job save fails between the attach and the dispatch', async () => {
      failFirstJobSaveAfterAttach();

      await expect(service.requestProvision(input)).rejects.toThrow('db blip');

      expect(provisionOperation.publish).not.toHaveBeenCalled();
      expect(clusterNetwork.detach).toHaveBeenCalledTimes(1);
      expect(clusterNetwork.detach).toHaveBeenCalledWith('dep-1', 'device-1');
    });

    it('releases a pending fabric apply when the job cannot be parked', async () => {
      failFirstJobSaveAfterAttach();
      clusterNetwork.attach.mockResolvedValueOnce({ pendingReason: 'waiting for the fabric apply' });

      await expect(service.requestProvision(input)).rejects.toThrow('db blip');

      expect(clusterNetwork.detach).toHaveBeenCalledTimes(1);
      expect(clusterNetwork.detach).toHaveBeenCalledWith('dep-1', 'device-1');
    });

    it('leaves the cluster network alone when the attach itself fails', async () => {
      clusterNetwork.attach.mockRejectedValueOnce(new Error('fabric refused'));

      await expect(service.requestProvision(input)).rejects.toThrow('fabric refused');

      expect(clusterNetwork.detach).not.toHaveBeenCalled();
    });

    it('tells the customer only a generic reason when a VPC hold finds no sdn provider', async () => {
      const guardRef = await Test.createTestingModule({
        providers: [
          ClusterNetworkService,
          {
            provide: PrismaClient,
            useValue: {
              device: {
                findUnique: vi.fn().mockResolvedValue({
                  zoneId: 'zone-1',
                  zone: { networkType: ZoneNetworkType.VPC, eastWestNetworkType: null },
                  server: { vpcCapable: true },
                }),
              },
              deployment: { findUnique: vi.fn().mockResolvedValue({ customerId: 'org-1' }) },
            },
          },
          { provide: PLUGIN_EVENT_BUS, useValue: { emit: vi.fn(), on: vi.fn(), off: vi.fn() } },
          {
            provide: HOST_CONTRACT_REGISTRY,
            useValue: { provider: () => undefined, choose: () => ({ status: 'off' }) },
          },
          { provide: 'LoggerServiceClusterNetworkService', useValue: { log: vi.fn(), warn: vi.fn(), error: vi.fn() } },
        ],
      }).compile();
      const guard = guardRef.get(ClusterNetworkService);
      clusterNetwork.attach.mockImplementationOnce((deploymentId: string, deviceId: string) =>
        guard.attach(deploymentId, deviceId),
      );

      await expect(service.requestProvision(input)).rejects.toThrow(
        'VPC networking is not available for this server. Contact support.',
      );

      const failed = eventBus.emit.mock.calls.find(([name]) => name === 'provision.failed');
      expect(failed?.[1]).toEqual(
        expect.objectContaining({ error: 'VPC networking is not available for this server. Contact support.' }),
      );
      expect(failed?.[1].error).not.toMatch(/device-1|zone-1|hydraos\//);
      expect(provisionOperation.publish).not.toHaveBeenCalled();
    });

    it('fails before dispatch when prepare does not return a deployment id', async () => {
      provisionOperation.createDeployment.mockResolvedValueOnce(undefined);

      await expect(service.requestProvision(input)).rejects.toThrow('Missing deployment id for provision hold');

      expect(clusterNetwork.attach).not.toHaveBeenCalled();
      expect(provisionOperation.publish).not.toHaveBeenCalled();
    });

    it('aborts without creating a reservation or deployment when the authorize gate vetoes', async () => {
      gateBus.runGate.mockRejectedValueOnce(new LifecycleGateRejection('payment declined'));

      await expect(service.requestProvision(input)).rejects.toBeInstanceOf(LifecycleGateRejection);

      expect(provisionOperation.createReservation).not.toHaveBeenCalled();
      expect(provisionOperation.createDeployment).not.toHaveBeenCalled();
      expect(provisionOperation.acceptInvite).not.toHaveBeenCalled();
      expect(provisionOperation.publish).not.toHaveBeenCalled();
      expect(eventBus.emit).not.toHaveBeenCalledWith('provision.failed', expect.anything());
      expect(eventBus.emit).not.toHaveBeenCalledWith('lifecycle.dispatched', expect.anything());
    });

    describe('failure after prepare created the deployment', () => {
      type FindOne = typeof DeploymentRecord.findOneUnscoped;
      let record: {
        data: { reservationId: string | null };
        endDeployment: ReturnType<typeof vi.fn>;
        save: ReturnType<typeof vi.fn>;
      };
      let findOne: ReturnType<typeof vi.spyOn>;
      let endActive: ReturnType<typeof vi.spyOn>;

      beforeEach(() => {
        record = {
          data: { reservationId: 'res-1' },
          endDeployment: vi.fn(),
          save: vi.fn().mockResolvedValue(undefined),
        };
        findOne = vi
          .spyOn(DeploymentRecord, 'findOneUnscoped')
          .mockResolvedValue(record as unknown as Awaited<ReturnType<FindOne>>);
        endActive = vi.spyOn(ReservationRecord, 'endActiveByIdUnscoped').mockResolvedValue(true);
      });

      const expectRentalEndedInOneTransaction = () => {
        expect(findOne).toHaveBeenCalledWith({ where: { id: 'dep-1', endDate: null } });
        expect(deviceTokens.runWithDeploymentTokenRevocation).toHaveBeenCalledWith(
          {
            deviceId: 'device-1',
            reason: DeviceTokenRevocationReason.DEPLOYMENT_ENDED,
            note: 'Deployment ended by failed provision job job-1',
          },
          expect.any(Function),
        );
        expect(record.endDeployment).toHaveBeenCalled();
        expect(record.save).toHaveBeenCalledWith({ tx });
        expect(endActive).toHaveBeenCalledWith('res-1', tx);
        expect(reservationsService.endReservation).not.toHaveBeenCalled();
      };

      it('ends the deployment, its tokens and the reservation, then republishes, when the fabric attach throws', async () => {
        clusterNetwork.attach.mockRejectedValueOnce(new Error('fabric refused'));

        await expect(service.requestProvision(input)).rejects.toThrow('fabric refused');

        expectRentalEndedInOneTransaction();
        expect(deviceRecordPublisher.writeForDevice).toHaveBeenCalledWith('device-1', { requestId: 'job-1' });
        expect(endActive.mock.invocationCallOrder[0]).toBeLessThan(
          deviceRecordPublisher.writeForDevice.mock.invocationCallOrder[0],
        );
      });

      it('keeps the original error and skips the fallback when the republish fails', async () => {
        clusterNetwork.attach.mockRejectedValueOnce(new Error('fabric refused'));
        deviceRecordPublisher.writeForDevice.mockRejectedValueOnce(new Error('redis down'));

        await expect(service.requestProvision(input)).rejects.toThrow('fabric refused');

        expectRentalEndedInOneTransaction();
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('redis down'), 'job-1');
      });

      it('ends the rental when the zone controller enqueue fails', async () => {
        provisionOperation.publish.mockRejectedValueOnce(new Error('zone controller enqueue failed'));

        await expect(service.requestProvision(input)).rejects.toThrow('zone controller enqueue failed');

        expectRentalEndedInOneTransaction();
        expect(deviceRecordPublisher.writeForDevice).toHaveBeenCalledWith('device-1', { requestId: 'job-1' });
      });

      it('falls back to ending the reservation when the deployment is already closed', async () => {
        findOne.mockResolvedValueOnce(null);
        clusterNetwork.attach.mockRejectedValueOnce(new Error('fabric refused'));

        await expect(service.requestProvision(input)).rejects.toThrow('fabric refused');

        expect(deviceTokens.runWithDeploymentTokenRevocation).not.toHaveBeenCalled();
        expect(deviceRecordPublisher.writeForDevice).not.toHaveBeenCalled();
        expect(reservationsService.endReservation).toHaveBeenCalledWith('res-1');
      });

      it('falls back to ending the reservation and keeps the original error when the transaction fails', async () => {
        deviceTokens.runWithDeploymentTokenRevocation.mockRejectedValueOnce(new Error('tx aborted'));
        clusterNetwork.attach.mockRejectedValueOnce(new Error('fabric refused'));

        await expect(service.requestProvision(input)).rejects.toThrow('fabric refused');

        expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('tx aborted'));
        expect(deviceRecordPublisher.writeForDevice).not.toHaveBeenCalled();
        expect(reservationsService.endReservation).toHaveBeenCalledWith('res-1');
      });

      it('leaves the live rental alone when a reprovision dispatch fails', async () => {
        reprovisionOperation.dispatch.mockRejectedValueOnce(new Error('zone controller enqueue failed'));

        await expect(service.requestReprovision({ ...input, operatingSystemSlug: 'ubuntu-22' })).rejects.toThrow(
          'zone controller enqueue failed',
        );

        expect(findOne).not.toHaveBeenCalled();
        expect(deviceTokens.runWithDeploymentTokenRevocation).not.toHaveBeenCalled();
        expect(deviceRecordPublisher.writeForDevice).not.toHaveBeenCalled();
      });

      it('does not touch tokens when prepare returned no deployment id', async () => {
        provisionOperation.createDeployment.mockResolvedValueOnce(undefined);

        await expect(service.requestProvision(input)).rejects.toThrow('Missing deployment id');

        expect(deviceTokens.runWithDeploymentTokenRevocation).not.toHaveBeenCalled();
        expect(reservationsService.endReservation).toHaveBeenCalledWith('res-1');
      });
    });
  });

  describe('gate deferral (defer / resume / abort)', () => {
    const provisionInput = {
      deviceId: 'device-1',
      userId: 'user-1',
      organizationId: 'org-1',
      deploymentName: 'my-box',
      operatingSystemSlug: 'ubuntu-22' as const,
      sshKeyIds: ['key-1'],
      diskLayouts: [],
      cloudInit: null,
      ipxeUrl: null,
      customizations: null,
      source: RequestSource.API,
    };

    const deferredProvisionJob = (phase: LifecycleJobPhase = LifecycleJobPhase.DEFERRED) =>
      LifecycleJobRecord.build({
        id: 'job-1',
        jobType: JobType.Provision,
        phase,
        deviceId: 'device-1',
        deploymentId: 'dep-1',
        organizationId: 'org-1',
        performedBy: 'user-1',
        source: RequestSource.API,
        payload: { operatingSystemSlug: 'ubuntu-22', request: provisionInput },
      });

    it('parks a provision in DEFERRED when the gate throws LifecycleGateDeferral — no dispatch', async () => {
      gateBus.runGate.mockRejectedValueOnce(new LifecycleGateDeferral('pending operator approval'));

      const job = await service.requestProvision(provisionInput);

      expect(job.data.phase).toBe(LifecycleJobPhase.DEFERRED);
      expect(provisionOperation.publish).not.toHaveBeenCalled();
      expect(eventBus.emit).toHaveBeenCalledWith(
        'lifecycle.deferred',
        expect.objectContaining({
          jobId: 'job-1',
          jobType: JobType.Provision,
          deploymentId: 'dep-1',
          reason: 'pending operator approval',
          cause: 'gate',
        }),
      );
      expect(eventBus.emit).not.toHaveBeenCalledWith('lifecycle.dispatched', expect.anything());
      expect(eventBus.emit).not.toHaveBeenCalledWith('provision.failed', expect.anything());
      expect(clusterNetwork.attach).not.toHaveBeenCalled();
    });

    it('records the deferring plugin on the job and the event when a gate parks a provision', async () => {
      gateBus.runGate.mockRejectedValueOnce(new AttributedGateDeferral('pending operator approval', 'operator-hub'));

      const job = await service.requestProvision(provisionInput);

      expect(job.data.deferredBy).toBe('operator-hub');
      expect(client.lifecycleJob.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ phase: LifecycleJobPhase.DEFERRED, deferredBy: 'operator-hub' }),
        }),
      );
      expect(eventBus.emit).toHaveBeenCalledWith(
        'lifecycle.deferred',
        expect.objectContaining({ cause: 'gate', deferredBy: 'operator-hub' }),
      );
    });

    it('records null for a gate deferral that no plugin attributed', async () => {
      gateBus.runGate.mockRejectedValueOnce(new LifecycleGateDeferral('pending operator approval'));

      const job = await service.requestProvision(provisionInput);

      expect(job.data.deferredBy).toBeNull();
      expect(eventBus.emit).toHaveBeenCalledWith(
        'lifecycle.deferred',
        expect.objectContaining({ cause: 'gate', deferredBy: null }),
      );
    });

    it('records null when the fabric holds a provision', async () => {
      clusterNetwork.attach.mockResolvedValueOnce({
        pendingReason: 'waiting for the InfiniBand partition 0x1000 apply',
      });

      const job = await service.requestProvision(provisionInput);

      expect(job.data.deferredBy).toBeNull();
      expect(eventBus.emit).toHaveBeenCalledWith(
        'lifecycle.deferred',
        expect.objectContaining({ cause: 'fabric', deferredBy: null }),
      );
    });

    it('claims DEFERRED with null when resumeDeferred parks the job again for the fabric', async () => {
      const job = deferredProvisionJob();
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
      const claimDeferral = vi.spyOn(LifecycleJobRecord, 'claimDeferral');
      clusterNetwork.attach.mockResolvedValueOnce({
        pendingReason: 'waiting for the InfiniBand partition 0x1000 apply',
      });

      await expect(service.resumeDeferred('job-1')).resolves.toBe(false);

      expect(claimDeferral).toHaveBeenCalledWith('job-1', LifecycleJobPhase.AUTHORIZING, null);
      expect(eventBus.emit).toHaveBeenCalledWith(
        'lifecycle.deferred',
        expect.objectContaining({ cause: 'fabric', deferredBy: null }),
      );
    });

    it('parks a provision in DEFERRED while the fabric apply is pending — the zone controller never hears of it', async () => {
      clusterNetwork.attach.mockResolvedValueOnce({
        pendingReason: 'waiting for the InfiniBand partition 0x1000 apply',
      });

      const job = await service.requestProvision(provisionInput);

      expect(job.data.phase).toBe(LifecycleJobPhase.DEFERRED);
      expect(clusterNetwork.attach).toHaveBeenCalledWith('dep-1', 'device-1');
      expect(provisionOperation.publish).not.toHaveBeenCalled();
      expect(eventBus.emit).toHaveBeenCalledWith(
        'lifecycle.deferred',
        expect.objectContaining({
          jobId: 'job-1',
          deploymentId: 'dep-1',
          reason: 'waiting for the InfiniBand partition 0x1000 apply',
          cause: 'fabric',
        }),
      );
      expect(eventBus.emit).not.toHaveBeenCalledWith('provision.started', expect.anything());
      expect(eventBus.emit).not.toHaveBeenCalledWith('lifecycle.dispatched', expect.anything());
    });

    it('aborts the provision and compensates when the fabric refuses the host', async () => {
      const record = {
        data: { reservationId: 'res-1' },
        endDeployment: vi.fn(),
        save: vi.fn().mockResolvedValue(undefined),
      };
      vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue(
        record as unknown as Awaited<ReturnType<typeof DeploymentRecord.findOneUnscoped>>,
      );
      const endActive = vi.spyOn(ReservationRecord, 'endActiveByIdUnscoped').mockResolvedValue(true);
      clusterNetwork.attach.mockRejectedValueOnce(new Error('host gpu-0001 has no InfiniBand GUIDs recorded'));

      await expect(service.requestProvision(provisionInput)).rejects.toThrow('no InfiniBand GUIDs');

      expect(provisionOperation.publish).not.toHaveBeenCalled();
      expect(record.endDeployment).toHaveBeenCalled();
      expect(endActive).toHaveBeenCalledWith('res-1', tx);
      expect(reservationsService.endReservation).not.toHaveBeenCalled();
      expect(eventBus.emit).toHaveBeenCalledWith(
        'provision.failed',
        expect.objectContaining({ jobId: 'job-1', deploymentId: 'dep-1', error: expect.stringContaining('GUIDs') }),
      );
      expect(eventBus.emit).not.toHaveBeenCalledWith('lifecycle.dispatched', expect.anything());
    });

    it('resumeDeferred parks the job again while the fabric apply is still pending', async () => {
      const job = deferredProvisionJob();
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
      clusterNetwork.attach.mockResolvedValueOnce({
        pendingReason: 'waiting for the InfiniBand partition 0x1000 apply',
      });

      await expect(service.resumeDeferred('job-1')).resolves.toBe(false);

      expect(provisionOperation.publish).not.toHaveBeenCalled();
      expect(job.data.phase).toBe(LifecycleJobPhase.DEFERRED);
      expect(eventBus.emit).toHaveBeenCalledWith(
        'lifecycle.deferred',
        expect.objectContaining({ jobId: 'job-1', deploymentId: 'dep-1', cause: 'fabric' }),
      );
      expect(eventBus.emit).not.toHaveBeenCalledWith('lifecycle.dispatched', expect.anything());
    });

    it('resumeDeferred releases the fabric when the hold loses its claim to a concurrent abort', async () => {
      const job = deferredProvisionJob();
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
      vi.spyOn(LifecycleJobRecord, 'claimTransition').mockResolvedValueOnce(true);
      vi.spyOn(LifecycleJobRecord, 'claimDeferral').mockResolvedValueOnce(false);
      clusterNetwork.attach.mockResolvedValueOnce({
        pendingReason: 'waiting for the InfiniBand partition 0x1000 apply',
      });

      await expect(service.resumeDeferred('job-1')).resolves.toBe(false);

      expect(clusterNetwork.detach).toHaveBeenCalledWith('dep-1', 'device-1');
      expect(provisionOperation.publish).not.toHaveBeenCalled();
    });

    it('resumeDeferred aborts the job and compensates when the fabric refuses the host', async () => {
      const job = deferredProvisionJob();
      const deployment = { data: { reservationId: 'res-1', endDate: null, isLocked: false } };
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
      vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue(deployment);
      clusterNetwork.attach.mockRejectedValueOnce(new Error('partition manager moved to netris'));

      await expect(service.resumeDeferred('job-1')).rejects.toThrow('partition manager moved to netris');

      expect(job.data.phase).toBe(LifecycleJobPhase.ABORTED);
      expect(provisionOperation.publish).not.toHaveBeenCalled();
      expect(reservationsService.endReservation).toHaveBeenCalledWith('res-1');
      expect(eventBus.emit).toHaveBeenCalledWith(
        'provision.failed',
        expect.objectContaining({ jobId: 'job-1', error: 'partition manager moved to netris' }),
      );
    });

    it.each([
      ['the fabric refuses the host', () => clusterNetwork.attach.mockRejectedValueOnce(new Error('refused'))],
      ['the dispatch fails', () => provisionOperation.publish.mockRejectedValueOnce(new Error('refused'))],
    ])('resumeDeferred releases the takeover claim when %s', async (_case, fail) => {
      const job = deferredProvisionJob();
      job.set({ payload: { ...z.record(z.unknown()).parse(job.data.payload), interruptibleClaimId: 'claim-1' } });
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
      vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue(null);
      fail();

      await expect(service.resumeDeferred('job-1')).rejects.toThrow('refused');

      expect(client.interruptibleClaim.delete).toHaveBeenCalledWith({ where: { id: 'claim-1' } });
    });

    it('resumeDeferred replays dispatch (gate NOT re-run) and emits lifecycle.dispatched', async () => {
      const job = deferredProvisionJob();
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

      await service.resumeDeferred('job-1');

      expect(gateBus.runGate).not.toHaveBeenCalled();
      expect(provisionOperation.assembleContextForResume).toHaveBeenCalled();
      expect(provisionOperation.assembleContextForReplay).not.toHaveBeenCalled();
      expect(provisionOperation.publish).toHaveBeenCalledWith(
        expect.objectContaining({ deviceId: 'device-1', operatingSystemSlug: 'ubuntu-22' }),
        'dep-1',
        ['k'],
        'job-1',
      );
      expect(job.data.phase).toBe(LifecycleJobPhase.DISPATCHED);
      expect(eventBus.emit).toHaveBeenCalledWith(
        'lifecycle.dispatched',
        expect.objectContaining({ jobType: JobType.Provision, deploymentId: 'dep-1' }),
      );
      expect(eventBus.emit).toHaveBeenCalledWith(
        'provision.started',
        expect.objectContaining({
          jobId: 'job-1',
          deviceId: 'device-1',
          deploymentId: 'dep-1',
          organizationId: 'org-1',
          internalProvision: false,
          manualBilling: false,
          billingFrequency: BillingFrequency.WEEKLY,
        }),
      );
    });

    it('resumeDeferred is a no-op for a job no longer in DEFERRED', async () => {
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(
        deferredProvisionJob(LifecycleJobPhase.DISPATCHED),
      );
      await service.resumeDeferred('job-1');
      expect(provisionOperation.publish).not.toHaveBeenCalled();
    });

    it('abortDeferred terminalizes, ends the orphaned deployment, and ends the reservation', async () => {
      const job = deferredProvisionJob();
      const deployment = {
        data: { id: 'dep-1', customerId: 'org-1', reservationId: 'res-1', endDate: null, isLocked: false },
        endDeployment: vi.fn().mockReturnThis(),
        save: vi.fn().mockResolvedValue(undefined),
      };
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
      vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue(deployment);

      await service.abortDeferred('job-1', 'no payment received');

      expect(deployment.endDeployment).toHaveBeenCalled();
      expect(deployment.save).toHaveBeenCalled();
      expect(notifications.clearHref).toHaveBeenCalledWith('org-1', '/deployments/dep-1');
      expect(deployment.endDeployment.mock.invocationCallOrder[0]).toBeLessThan(
        notifications.clearHref.mock.invocationCallOrder[0],
      );
      expect(deviceTokens.runWithDeploymentTokenRevocation).toHaveBeenCalledWith(
        {
          deviceId: 'device-1',
          reason: DeviceTokenRevocationReason.DEPLOYMENT_ENDED,
          note: 'Deployment ended by aborted job job-1',
        },
        expect.any(Function),
      );
      expect(job.data.phase).toBe(LifecycleJobPhase.ABORTED);
      expect(provisionOperation.publish).not.toHaveBeenCalled();
      expect(eventBus.emit).toHaveBeenCalledWith(
        'provision.failed',
        expect.objectContaining({ jobId: 'job-1', deploymentId: 'dep-1', error: 'no payment received' }),
      );
      expect(reservationsService.endReservation).toHaveBeenCalledWith('res-1');
    });

    it('abortDeferred ends a locked deployment', async () => {
      const job = deferredProvisionJob();
      const deployment = {
        data: { reservationId: 'res-1', endDate: null, isLocked: true },
        endDeployment: vi.fn().mockReturnThis(),
        save: vi.fn().mockResolvedValue(undefined),
      };
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
      vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue(deployment);

      await expect(service.abortDeferred('job-1', 'declined')).resolves.toBe(true);

      expect(deployment.endDeployment).toHaveBeenCalled();
      expect(deployment.save).toHaveBeenCalled();
      expect(job.data.phase).toBe(LifecycleJobPhase.ABORTED);
      expect(reservationsService.endReservation).toHaveBeenCalledWith('res-1');
    });

    it('abortDeferred marks provision.failed when the plugin already notified the customer', async () => {
      const job = deferredProvisionJob();
      const deployment = {
        data: { reservationId: 'res-1', endDate: null, isLocked: false },
        endDeployment: vi.fn().mockReturnThis(),
        save: vi.fn().mockResolvedValue(undefined),
      };
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
      vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue(deployment);

      await service.abortDeferred('job-1', 'dfgdfg', { customerNotified: true });

      expect(eventBus.emit).toHaveBeenCalledWith(
        'provision.failed',
        expect.objectContaining({ jobId: 'job-1', error: 'dfgdfg', customerNotified: true }),
      );
    });

    it('abortDeferred leaves customerNotified off provision.failed when the plugin passes no options', async () => {
      const job = deferredProvisionJob();
      const deployment = {
        data: { reservationId: 'res-1', endDate: null, isLocked: false },
        endDeployment: vi.fn().mockReturnThis(),
        save: vi.fn().mockResolvedValue(undefined),
      };
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
      vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue(deployment);

      await service.abortDeferred('job-1', 'dfgdfg');

      const failed = eventBus.emit.mock.calls.filter(([name]) => name === 'provision.failed');
      expect(failed).toHaveLength(1);
      expect(failed[0]?.[1]).not.toHaveProperty('customerNotified');
    });

    describe('abortDeferred and the cluster network', () => {
      const idleDeployment = () => ({
        data: { reservationId: 'res-1', endDate: null, isLocked: false },
        endDeployment: vi.fn().mockReturnThis(),
        save: vi.fn().mockResolvedValue(undefined),
      });

      it('detaches the network of a job the host parked for it, after the claim', async () => {
        vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(deferredProvisionJob());
        vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue(idleDeployment());
        const claim = vi.spyOn(LifecycleJobRecord, 'claimTransition');

        await expect(service.abortDeferred('job-1', 'sdn failed')).resolves.toBe(true);

        expect(clusterNetwork.detach).toHaveBeenCalledTimes(1);
        expect(clusterNetwork.detach).toHaveBeenCalledWith('dep-1', 'device-1');
        expect(claim.mock.invocationCallOrder[0]).toBeLessThan(clusterNetwork.detach.mock.invocationCallOrder[0]);
      });

      it('leaves the network alone for a job a gate parked', async () => {
        const job = deferredProvisionJob(LifecycleJobPhase.AUTHORIZING);
        job.defer('operator-hub');
        vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
        vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue(idleDeployment());

        await expect(service.abortDeferred('job-1', 'declined')).resolves.toBe(true);

        expect(clusterNetwork.detach).not.toHaveBeenCalled();
      });

      it('leaves the network alone when the claim is lost', async () => {
        vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(deferredProvisionJob());
        vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue(idleDeployment());
        vi.spyOn(LifecycleJobRecord, 'claimTransition').mockResolvedValue(false);

        await expect(service.abortDeferred('job-1', 'sdn failed')).resolves.toBe(false);

        expect(clusterNetwork.detach).not.toHaveBeenCalled();
      });
    });

    it('abortDeferred returns true when it aborts and false on a no-op', async () => {
      const deployment = {
        data: { reservationId: 'res-1', endDate: null, isLocked: false },
        endDeployment: vi.fn().mockReturnThis(),
        save: vi.fn().mockResolvedValue(undefined),
      };
      vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue(deployment);
      const spy = vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(deferredProvisionJob());
      await expect(service.abortDeferred('job-1', 'declined')).resolves.toBe(true);

      spy.mockResolvedValue(deferredProvisionJob(LifecycleJobPhase.ABORTED));
      await expect(service.abortDeferred('job-1', 'declined')).resolves.toBe(false);
    });

    it('resumeDeferred returns true when it advances the job and false on a no-op', async () => {
      const spy = vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(deferredProvisionJob());
      await expect(service.resumeDeferred('job-1')).resolves.toBe(true);

      spy.mockResolvedValue(deferredProvisionJob(LifecycleJobPhase.DISPATCHED));
      await expect(service.resumeDeferred('job-1')).resolves.toBe(false);
    });

    it('resumeDeferred completes the interruptible claim and emits provision.started for a linked provision', async () => {
      const job = LifecycleJobRecord.build({
        id: 'job-1',
        jobType: JobType.Provision,
        phase: LifecycleJobPhase.DEFERRED,
        deviceId: 'device-1',
        deploymentId: 'dep-1',
        organizationId: 'org-1',
        performedBy: 'user-1',
        source: RequestSource.API,
        payload: { interruptible: true, interruptibleClaimId: 'claim-1', request: provisionInput },
      });
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

      await expect(service.resumeDeferred('job-1')).resolves.toBe(true);

      expect(provisionOperation.publish).toHaveBeenCalled();
      expect(client.interruptibleClaim.update).toHaveBeenCalledWith({
        where: { id: 'claim-1' },
        data: { status: 'Complete' },
      });
      expect(eventBus.emit).toHaveBeenCalledWith(
        'provision.started',
        expect.objectContaining({
          jobId: 'job-1',
          internalProvision: false,
          manualBilling: false,
          billingFrequency: BillingFrequency.WEEKLY,
        }),
      );
    });
  });

  describe('maintenance gate', () => {
    const provisionInput = {
      deviceId: 'device-1',
      userId: 'user-1',
      organizationId: 'org-1',
      deploymentName: 'my-box',
      operatingSystemSlug: 'ubuntu-22' as const,
      sshKeyIds: ['key-1'],
      diskLayouts: [],
      cloudInit: null,
      ipxeUrl: null,
      customizations: null,
      source: RequestSource.API,
    };
    const powerInput = { deviceId: 'device-1', userId: 'user-1', organizationId: 'org-1', source: RequestSource.API };
    const bypass = { bypassMaintenanceGate: true };

    const windows: Array<[string, { device: { message: string } | null; zone: { message: string } | null }, string]> = [
      ['device window', { device: { message: 'Swapping DIMMs' }, zone: null }, 'Swapping DIMMs'],
      ['zone window', { device: null, zone: { message: 'Zone power work' } }, 'Zone power work'],
    ];

    const windowPrisma = {
      device: { findUnique: vi.fn() },
      deviceMaintenance: { findFirst: vi.fn() },
      zoneMaintenance: { findFirst: vi.fn() },
    };

    function openWindow(active: { device: { message: string } | null; zone: { message: string } | null }) {
      windowPrisma.device.findUnique.mockResolvedValue({ zoneId: 'zone-1' });
      windowPrisma.deviceMaintenance.findFirst.mockResolvedValue(active.device);
      windowPrisma.zoneMaintenance.findFirst.mockResolvedValue(active.zone);
    }

    beforeEach(() => {
      openWindow({ device: null, zone: null });
      const realGate = new MaintenanceGateService(windowPrisma as unknown as PrismaClient);
      maintenanceGate.assertDeviceNotUnderMaintenance.mockImplementation((deviceId: string) =>
        realGate.assertDeviceNotUnderMaintenance(deviceId),
      );
    });

    type Call = (svc: LifecycleService, options?: { bypassMaintenanceGate?: boolean }) => Promise<unknown>;
    const bypassableRequests: Array<[string, JobType, Call, () => ReturnType<typeof vi.fn>]> = [
      [
        'requestProvisionAsOperator',
        JobType.Provision,
        (svc, options) => svc.requestProvisionAsOperator(provisionInput, undefined, options),
        () => provisionOperation.publish,
      ],
      [
        'requestReprovision',
        JobType.Reprovision,
        (svc, options) => svc.requestReprovision(provisionInput, undefined, options),
        () => reprovisionOperation.dispatch,
      ],
      [
        'requestReboot',
        JobType.Reboot,
        (svc, options) => svc.requestReboot(powerInput, options),
        () => rebootOperation.dispatch,
      ],
      [
        'requestPowerControl on',
        JobType.PowerOn,
        (svc, options) => svc.requestPowerControl({ ...powerInput, operation: 'on' }, options),
        () => powerControlOperation.dispatch,
      ],
      [
        'requestPowerControl off',
        JobType.PowerOff,
        (svc, options) => svc.requestPowerControl({ ...powerInput, operation: 'off' }, options),
        () => powerControlOperation.dispatch,
      ],
    ];

    const dispatchMocks = () => [
      provisionOperation.publish,
      reprovisionOperation.dispatch,
      rebootOperation.dispatch,
      powerControlOperation.dispatch,
    ];

    it('covers every gated job type and leaves deprovision out', () => {
      expect(new Set(bypassableRequests.map(([, jobType]) => jobType))).toEqual(MAINTENANCE_GATED_JOB_TYPES);
      expect(MAINTENANCE_GATED_JOB_TYPES.has(JobType.Deprovision)).toBe(false);
    });

    describe.each(windows)('under a %s', (_kind, active, message) => {
      beforeEach(() => openWindow(active));

      it.each(bypassableRequests)('%s without options rejects with the window message', async (_name, _t, call) => {
        const error = await call(service).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(ConflictException);
        expect(error).toMatchObject({ message });
        expect(maintenanceGate.assertDeviceNotUnderMaintenance).toHaveBeenCalledWith('device-1');
        expect(client.lifecycleJob.create).not.toHaveBeenCalled();
        for (const dispatch of dispatchMocks()) expect(dispatch).not.toHaveBeenCalled();
      });

      it.each(bypassableRequests)(
        '%s with the bypass creates the job and dispatches once',
        async (_name, jobType, call, dispatch) => {
          await call(service, bypass);

          expect(maintenanceGate.assertDeviceNotUnderMaintenance).not.toHaveBeenCalled();
          expect(client.lifecycleJob.create).toHaveBeenCalledOnce();
          const data = client.lifecycleJob.create.mock.calls[0][0].data;
          expect(data.jobType).toBe(jobType);
          expect(data.payload).not.toHaveProperty('bypassMaintenanceGate');
          if (jobType === JobType.Provision || jobType === JobType.Reprovision) {
            expect(data.payload).toHaveProperty('request');
            expect(data.payload).not.toHaveProperty('request.bypassMaintenanceGate');
          }
          expect(dispatch()).toHaveBeenCalledOnce();
        },
      );

      it('customer requestProvision has no bypass and rejects before creating a job', async () => {
        const error = await service.requestProvision(provisionInput).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(ConflictException);
        expect(error).toMatchObject({ message });
        expect(client.lifecycleJob.create).not.toHaveBeenCalled();
        expect(provisionOperation.publish).not.toHaveBeenCalled();
      });

      it('the bypass still runs the provision.authorize gate and honours its veto', async () => {
        gateBus.runGate.mockRejectedValueOnce(new LifecycleGateRejection('payment declined'));

        await expect(service.requestProvisionAsOperator(provisionInput, undefined, bypass)).rejects.toBeInstanceOf(
          LifecycleGateRejection,
        );
        expect(gateBus.runGate).toHaveBeenCalledWith('provision.authorize', expect.anything(), expect.anything());
        expect(provisionOperation.publish).not.toHaveBeenCalled();
      });

      it('the bypass still refuses while another request holds the device claim', async () => {
        await deviceClaim.acquire('device-1');

        await expect(service.requestReboot(powerInput, bypass)).rejects.toThrow(
          'Another lifecycle request for this server is still being processed',
        );
        expect(client.lifecycleJob.create).not.toHaveBeenCalled();
        expect(rebootOperation.dispatch).not.toHaveBeenCalled();
      });

      it('the bypass still refuses while a zone controller saga is live', async () => {
        deviceContext.getDeviceZoneId.mockResolvedValue('zone-1');
        zctrlQueue.findLiveDeviceLockSaga.mockResolvedValue('power_off');

        await expect(service.requestPowerControl({ ...powerInput, operation: 'on' }, bypass)).rejects.toThrow(
          'A previous power off is still running on this server. Try again once it has finished.',
        );
        expect(client.lifecycleJob.create).not.toHaveBeenCalled();
        expect(powerControlOperation.dispatch).not.toHaveBeenCalled();
      });

      it('leaves the customer end-rental deprovision ungated', async () => {
        await service.requestDeprovision(powerInput);

        expect(maintenanceGate.assertDeviceNotUnderMaintenance).not.toHaveBeenCalled();
        expect(deprovisionOperation.dispatch).toHaveBeenCalled();
      });

      describe('operator adapter vs customer callers', () => {
        const operatorProvision = {
          ...provisionInput,
          operatingSystemSlug: 'ubuntu-22.04',
          sshKeyIds: ['11111111-1111-4111-8111-111111111111'],
          source: RequestSource.ADMIN,
        };
        const operatorPower = { ...powerInput, source: RequestSource.ADMIN };
        let adapter: HostPluginLifecycleRequests;

        beforeEach(() => {
          vi.spyOn(DeploymentRecord, 'findAggregateUnscoped').mockResolvedValue(null);
          adapter = new HostPluginLifecycleRequests(service);
        });

        it.each([
          ['requestProvision', () => adapter.requestProvision(operatorProvision)],
          ['requestReprovision', () => adapter.requestReprovision(operatorProvision)],
          ['requestReboot', () => adapter.requestReboot(operatorPower)],
          ['requestPowerControl on', () => adapter.requestPowerControl({ ...operatorPower, operation: 'on' })],
          ['requestPowerControl off', () => adapter.requestPowerControl({ ...operatorPower, operation: 'off' })],
          ['requestDeprovision', () => adapter.requestDeprovision(operatorPower)],
          [
            'requestLifecycleDeprovision',
            () =>
              adapter.requestLifecycleDeprovision({
                deviceId: 'device-1',
                userId: 'user-1',
                source: RequestSource.ADMIN,
              }),
          ],
        ])('staff %s resolves to a job ref', async (_name, call) => {
          const ref = await call();

          expect(ref).toEqual(expect.objectContaining({ jobId: 'job-1', phase: LifecycleJobPhase.DISPATCHED }));
        });

        it('staff end-rental still runs deprovision.authorize and honours its veto', async () => {
          gateBus.runGate.mockRejectedValueOnce(new LifecycleGateRejection('payment failed'));

          await expect(adapter.requestDeprovision(operatorPower)).rejects.toBeInstanceOf(LifecycleGateRejection);
          expect(gateBus.runGate).toHaveBeenCalledWith(
            'deprovision.authorize',
            expect.objectContaining({ deviceId: 'device-1' }),
            { override: false },
          );
          expect(deprovisionOperation.dispatch).not.toHaveBeenCalled();
        });

        describe.each([
          ['demand org', 'renter-org', RequestSource.UI],
          ['supply org', 'owner-org', RequestSource.API],
        ])('a %s customer', (_org, organizationId, source) => {
          const customerProvision = { ...provisionInput, organizationId, source };
          const customerPower = { ...powerInput, organizationId, source };

          it.each([
            ['requestProvision', () => service.requestProvision(customerProvision)],
            ['requestReprovision', () => service.requestReprovision(customerProvision)],
            ['requestReboot', () => service.requestReboot(customerPower)],
            ['requestPowerControl on', () => service.requestPowerControl({ ...customerPower, operation: 'on' })],
            ['requestPowerControl off', () => service.requestPowerControl({ ...customerPower, operation: 'off' })],
          ])('is refused %s with the window message', async (_name, call) => {
            const error = await call().catch((e: unknown) => e);

            expect(error).toBeInstanceOf(ConflictException);
            expect(error).toMatchObject({ message });
            expect(client.lifecycleJob.create).not.toHaveBeenCalled();
          });
        });
      });
    });
  });

  describe('requestDeprovision', () => {
    const input = { deviceId: 'device-1', userId: 'user-1', organizationId: 'org-1', source: RequestSource.API };

    it('assembles context, runs the authorize gate, dispatches, and emits with the deployment id', async () => {
      const job = await service.requestDeprovision(input);

      expect(deprovisionOperation.assembleContext).toHaveBeenCalledWith('device-1', 'org-1');
      expect(gateBus.runGate).toHaveBeenCalledWith(
        'deprovision.authorize',
        {
          jobId: 'job-1',
          deviceId: 'device-1',
          deploymentId: 'dep-1',
          organizationId: 'org-1',
        },
        { override: false },
      );
      expect(deprovisionOperation.dispatch).toHaveBeenCalledWith({
        deviceId: 'device-1',
        organizationId: 'org-1',
        deploymentId: 'dep-1',
        jobId: 'job-1',
      });
      expect(job.data.phase).toBe(LifecycleJobPhase.DISPATCHED);
      expect(eventBus.emit).toHaveBeenCalledWith(
        'lifecycle.dispatched',
        expect.objectContaining({ jobType: JobType.Deprovision, deploymentId: 'dep-1' }),
      );
    });

    it('aborts before dispatch when the authorize gate vetoes', async () => {
      gateBus.runGate.mockRejectedValueOnce(new LifecycleGateRejection('payment failed'));
      await expect(service.requestDeprovision(input)).rejects.toBeInstanceOf(LifecycleGateRejection);
      expect(deprovisionOperation.dispatch).not.toHaveBeenCalled();
      expect(eventBus.emit.mock.calls).toEqual([
        [
          'lifecycle.failed',
          expect.objectContaining({ jobType: JobType.Deprovision, aborted: true, error: 'payment failed' }),
        ],
      ]);
    });

    it('converts a gate deferral into a rejection — a deprovision cannot be parked/resumed', async () => {
      gateBus.runGate.mockRejectedValueOnce(new LifecycleGateDeferral('pending operator approval'));
      await expect(service.requestDeprovision(input)).rejects.toBeInstanceOf(LifecycleGateRejection);
      expect(deprovisionOperation.dispatch).not.toHaveBeenCalled();
      expect(eventBus.emit).not.toHaveBeenCalledWith('lifecycle.deferred', expect.anything());
    });

    it('threads gateOverride:true through to runGate so an operator can force past plugin vetoes', async () => {
      const job = await service.requestDeprovision({ ...input, gateOverride: true });

      expect(gateBus.runGate).toHaveBeenCalledWith(
        'deprovision.authorize',
        {
          jobId: 'job-1',
          deviceId: 'device-1',
          deploymentId: 'dep-1',
          organizationId: 'org-1',
        },
        { override: true, overrideBy: 'user-1' },
      );
      expect(deprovisionOperation.dispatch).toHaveBeenCalled();
      expect(job.data.phase).toBe(LifecycleJobPhase.DISPATCHED);
    });

    it('rejects an undispatchable device before any job, gate, fabric detach or dispatch', async () => {
      const ipmiError = new BadRequestException('Device device-1 has no IPv4 IPMI address on its management interface');
      deprovisionOperation.assembleContext.mockRejectedValueOnce(ipmiError);

      await expect(service.requestDeprovision(input)).rejects.toBe(ipmiError);
      expect(client.lifecycleJob.create).not.toHaveBeenCalled();
      expect(gateBus.runGate).not.toHaveBeenCalled();
      expect(clusterNetwork.detach).not.toHaveBeenCalled();
      expect(deprovisionOperation.dispatch).not.toHaveBeenCalled();
    });
  });

  describe('a deprovision that names its expected rental', () => {
    const owned = { deviceId: 'device-1', userId: 'user-1', organizationId: 'org-1', source: RequestSource.API };
    const { organizationId: _none, ...unowned } = owned;
    type FindOne = typeof DeploymentRecord.findOneUnscoped;
    let active: { id: string; customerId: string } | null;

    const end = (expectedDeploymentId?: string) => service.requestDeprovision({ ...owned, expectedDeploymentId });
    const wipe = (expectedDeploymentId?: null) =>
      service.requestDeprovisionWithoutDeployment({ ...unowned, expectedDeploymentId });
    const swapOnClaim = (next: typeof active) =>
      deviceClaim.acquire.mockImplementationOnce(async () => {
        active = next;
        return 'claim-1';
      });
    const expectNothingDone = () => {
      expect(client.lifecycleJob.create).not.toHaveBeenCalled();
      expect(gateBus.runGate).not.toHaveBeenCalled();
      expect(clusterNetwork.detach).not.toHaveBeenCalled();
      expect(deprovisionOperation.dispatch).not.toHaveBeenCalled();
      expect(deprovisionOperation.dispatchWithoutDeployment).not.toHaveBeenCalled();
      expect(eventBus.emit).not.toHaveBeenCalled();
    };

    beforeEach(() => {
      active = { id: 'dep-1', customerId: 'org-1' };
      vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockImplementation(
        async () => (active && { data: active }) as unknown as Awaited<ReturnType<FindOne>>,
      );
      vi.spyOn(DeploymentRecord, 'findAggregateUnscoped').mockResolvedValue(null);
    });

    it.each<[string, typeof active, () => Promise<unknown>]>([
      ['another rental is active', { id: 'dep-2', customerId: 'org-1' }, () => end('dep-1')],
      ['another customer rents the server', { id: 'dep-2', customerId: 'org-2' }, () => end('dep-1')],
      ['the expected rental has ended', null, () => end('dep-1')],
      ['a rental exists where none was expected', { id: 'dep-1', customerId: 'org-1' }, () => wipe(null)],
    ])('refuses with 409 and does nothing when %s', async (_label, rental, request) => {
      active = rental;

      await expect(request()).rejects.toBeInstanceOf(ConflictException);

      expectNothingDone();
      expect(deviceClaim.release).toHaveBeenCalledWith('device-1', 'claim-1');
    });

    it('reads the rental only once it holds the claim', async () => {
      swapOnClaim({ id: 'dep-2', customerId: 'org-1' });
      await expect(end('dep-1')).rejects.toBeInstanceOf(ConflictException);

      active = null;
      swapOnClaim({ id: 'dep-3', customerId: 'org-1' });
      await expect(wipe(null)).rejects.toBeInstanceOf(ConflictException);

      expectNothingDone();
    });

    it('refuses the wrong customer of the expected rental with 404 and does nothing', async () => {
      active = { id: 'dep-1', customerId: 'org-2' };

      await expect(end('dep-1')).rejects.toBeInstanceOf(NotFoundException);

      expectNothingDone();
    });

    it('ends the expected rental, and wipes a server that has none as expected', async () => {
      await end('dep-1');
      expect(deprovisionOperation.dispatch).toHaveBeenCalledExactlyOnceWith({
        deviceId: 'device-1',
        organizationId: 'org-1',
        deploymentId: 'dep-1',
        jobId: 'job-1',
      });

      active = null;
      await wipe(null);
      expect(deprovisionOperation.dispatchWithoutDeployment).toHaveBeenCalledOnce();
    });

    it('does not compare anything when the caller names no expected rental', async () => {
      active = { id: 'dep-2', customerId: 'org-1' };

      await end();
      await wipe();

      expect(DeploymentRecord.findOneUnscoped).not.toHaveBeenCalled();
      expect(deprovisionOperation.dispatch).toHaveBeenCalledOnce();
      expect(deprovisionOperation.dispatchWithoutDeployment).toHaveBeenCalledOnce();
    });
  });

  describe('requestDeprovisionWithoutDeployment', () => {
    const input = { deviceId: 'device-1', userId: 'user-1', source: RequestSource.API };

    it('rejects when the device has an active deployment, without dispatching', async () => {
      vi.spyOn(DeploymentRecord, 'findAggregateUnscoped').mockResolvedValue({
        id: 'dep-1',
      } as unknown as Awaited<ReturnType<typeof DeploymentRecord.findAggregateUnscoped>>);

      await expect(service.requestDeprovisionWithoutDeployment(input)).rejects.toBeInstanceOf(BadRequestException);
      expect(deprovisionOperation.dispatchWithoutDeployment).not.toHaveBeenCalled();
      expect(gateBus.runGate).not.toHaveBeenCalled();
    });

    it('dispatches without a gate or deployment when the device is free', async () => {
      vi.spyOn(DeploymentRecord, 'findAggregateUnscoped').mockResolvedValue(null);

      const job = await service.requestDeprovisionWithoutDeployment(input);

      expect(gateBus.runGate).not.toHaveBeenCalled();
      expect(deprovisionOperation.dispatchWithoutDeployment).toHaveBeenCalledWith({
        deviceId: 'device-1',
        jobId: 'job-1',
      });
      expect(job.data.phase).toBe(LifecycleJobPhase.DISPATCHED);
      expect(job.data.deploymentId).toBeNull();
      expect(job.data.organizationId).toBeNull();
      expect(eventBus.emit).toHaveBeenCalledWith(
        'lifecycle.dispatched',
        expect.objectContaining({
          jobType: JobType.Deprovision,
          deploymentId: null,
          organizationId: null,
        }),
      );
    });

    it('rejects an undispatchable device before any job or wipe dispatch', async () => {
      vi.spyOn(DeploymentRecord, 'findAggregateUnscoped').mockResolvedValue(null);
      const ipmiError = new BadRequestException('Device device-1 has no IPv4 IPMI address on its management interface');
      deprovisionOperation.assertDispatchable.mockRejectedValueOnce(ipmiError);

      await expect(service.requestDeprovisionWithoutDeployment(input)).rejects.toBe(ipmiError);
      expect(deprovisionOperation.assertDispatchable).toHaveBeenCalledWith('device-1');
      expect(client.lifecycleJob.create).not.toHaveBeenCalled();
      expect(deprovisionOperation.dispatchWithoutDeployment).not.toHaveBeenCalled();
    });
  });

  describe('requestInterruptibleDeprovision', () => {
    const input = {
      deviceId: 'device-1',
      userId: 'user-1',
      organizationId: 'org-1',
      source: RequestSource.API,
      interruptionWarningTime: 300_000,
    };

    it('marks the interruption, parks in SCHEDULED, emits scheduled, and arms the grace timer', async () => {
      const deployment = {
        setScheduledInterruptionTime: vi.fn().mockReturnThis(),
        save: vi.fn().mockResolvedValue(undefined),
      };
      vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue(
        deployment as unknown as Awaited<ReturnType<typeof DeploymentRecord.findOneUnscoped>>,
      );

      const job = await service.requestInterruptibleDeprovision(input);

      expect(deployment.setScheduledInterruptionTime).toHaveBeenCalledWith(300_000);
      expect(job.data.phase).toBe(LifecycleJobPhase.SCHEDULED);
      expect(eventBus.emit).toHaveBeenCalledWith(
        'deployment.interruption.scheduled',
        expect.objectContaining({ deploymentId: 'dep-1', organizationId: 'org-1' }),
      );
      expect(scheduledQueue.add).toHaveBeenCalledWith(
        'resume',
        { jobId: 'job-1' },
        expect.objectContaining({ delay: 300_000, jobId: 'job-1' }),
      );
      expect(deprovisionOperation.dispatch).not.toHaveBeenCalled();
    });
  });

  describe('resumeScheduled', () => {
    const scheduledJob = (phase: LifecycleJobPhase) =>
      LifecycleJobRecord.build({
        id: 'job-1',
        jobType: JobType.Deprovision,
        phase,
        deviceId: 'device-1',
        deploymentId: 'dep-1',
        organizationId: 'org-1',
        performedBy: 'user-1',
        source: RequestSource.API,
        payload: {},
      });

    it('authorizes and dispatches a SCHEDULED job, emitting lifecycle.dispatched', async () => {
      const job = scheduledJob(LifecycleJobPhase.SCHEDULED);
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

      await service.resumeScheduled('job-1');

      expect(gateBus.runGate).toHaveBeenCalledWith(
        'deprovision.authorize',
        {
          jobId: 'job-1',
          deviceId: 'device-1',
          deploymentId: 'dep-1',
          organizationId: 'org-1',
        },
        { override: false },
      );
      expect(deprovisionOperation.dispatch).toHaveBeenCalledWith({
        deviceId: 'device-1',
        organizationId: 'org-1',
        deploymentId: 'dep-1',
        jobId: 'job-1',
      });
      expect(job.data.phase).toBe(LifecycleJobPhase.DISPATCHED);
      expect(eventBus.emit).toHaveBeenCalledWith(
        'lifecycle.dispatched',
        expect.objectContaining({ jobType: JobType.Deprovision, deploymentId: 'dep-1' }),
      );
    });

    it('skips a job that is not SCHEDULED', async () => {
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(scheduledJob(LifecycleJobPhase.COMPLETED));
      await service.resumeScheduled('job-1');
      expect(deprovisionOperation.dispatch).not.toHaveBeenCalled();
    });

    it('aborts and clears the interruption when the gate vetoes (permanent, no retry)', async () => {
      const job = scheduledJob(LifecycleJobPhase.SCHEDULED);
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
      gateBus.runGate.mockRejectedValueOnce(new LifecycleGateRejection('not allowed'));
      const deployment = {
        clearScheduledInterruptionTime: vi.fn().mockReturnThis(),
        save: vi.fn().mockResolvedValue(undefined),
      };
      vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue(
        deployment as unknown as Awaited<ReturnType<typeof DeploymentRecord.findOneUnscoped>>,
      );

      await expect(service.resumeScheduled('job-1')).resolves.toBeUndefined();

      expect(deprovisionOperation.dispatch).not.toHaveBeenCalled();
      expect(deployment.clearScheduledInterruptionTime).toHaveBeenCalled();
      expect(deployment.save).toHaveBeenCalled();
      expect(job.data.phase).toBe(LifecycleJobPhase.ABORTED);
      expect(eventBus.emit).toHaveBeenCalledWith(
        'lifecycle.failed',
        expect.objectContaining({ jobType: JobType.Deprovision, aborted: true, error: 'not allowed' }),
      );
    });

    it('aborts and clears the interruption when a fail-closed gate is unavailable (permanent, no retry)', async () => {
      const job = scheduledJob(LifecycleJobPhase.SCHEDULED);
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
      gateBus.runGate.mockRejectedValueOnce(new GateUnavailableError('deprovision.authorize', 'billing'));
      const deployment = {
        clearScheduledInterruptionTime: vi.fn().mockReturnThis(),
        save: vi.fn().mockResolvedValue(undefined),
      };
      vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue(
        deployment as unknown as Awaited<ReturnType<typeof DeploymentRecord.findOneUnscoped>>,
      );

      await expect(service.resumeScheduled('job-1')).resolves.toBeUndefined();

      expect(deprovisionOperation.dispatch).not.toHaveBeenCalled();
      expect(deployment.clearScheduledInterruptionTime).toHaveBeenCalled();
      expect(deployment.save).toHaveBeenCalled();
      expect(job.data.phase).toBe(LifecycleJobPhase.ABORTED);
    });

    it('aborts and clears the interruption when the deployment is locked (permanent, no retry)', async () => {
      const job = scheduledJob(LifecycleJobPhase.SCHEDULED);
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
      deprovisionOperation.dispatch.mockRejectedValueOnce(
        new BadRequestException('Cannot deprovision a locked deployment'),
      );
      const deployment = {
        clearScheduledInterruptionTime: vi.fn().mockReturnThis(),
        save: vi.fn().mockResolvedValue(undefined),
      };
      vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue(
        deployment as unknown as Awaited<ReturnType<typeof DeploymentRecord.findOneUnscoped>>,
      );

      await expect(service.resumeScheduled('job-1')).resolves.toBeUndefined();

      expect(deployment.clearScheduledInterruptionTime).toHaveBeenCalled();
      expect(job.data.phase).toBe(LifecycleJobPhase.FAILED);
    });

    it('reschedules (keeps the interruption, rethrows) when dispatch fails transiently', async () => {
      const job = scheduledJob(LifecycleJobPhase.SCHEDULED);
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
      deprovisionOperation.dispatch.mockRejectedValueOnce(new Error('zone controller unreachable'));
      const clearSpy = vi.spyOn(DeploymentRecord, 'findOneUnscoped');

      await expect(service.resumeScheduled('job-1')).rejects.toThrow('zone controller unreachable');

      expect(job.data.phase).toBe(LifecycleJobPhase.SCHEDULED);
      expect(clearSpy).not.toHaveBeenCalled();
    });

    it('reschedules when the gate fails transiently (non-veto error)', async () => {
      const job = scheduledJob(LifecycleJobPhase.SCHEDULED);
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
      gateBus.runGate.mockRejectedValueOnce(new Error('billing service unavailable'));
      const clearSpy = vi.spyOn(DeploymentRecord, 'findOneUnscoped');

      await expect(service.resumeScheduled('job-1')).rejects.toThrow('billing service unavailable');

      expect(deprovisionOperation.dispatch).not.toHaveBeenCalled();
      expect(job.data.phase).toBe(LifecycleJobPhase.SCHEDULED);
      expect(clearSpy).not.toHaveBeenCalled();
    });

    it('cedes without running the gate when the job leaves SCHEDULED concurrently', async () => {
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(scheduledJob(LifecycleJobPhase.SCHEDULED));
      vi.spyOn(LifecycleJobRecord, 'claimTransition').mockResolvedValue(false);

      await expect(service.resumeScheduled('job-1')).resolves.toBeUndefined();

      expect(gateBus.runGate).not.toHaveBeenCalled();
      expect(deprovisionOperation.dispatch).not.toHaveBeenCalled();
      expect(eventBus.emit).not.toHaveBeenCalled();
    });

    it('skips dispatch when inbound results resolve the job mid-resume', async () => {
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(scheduledJob(LifecycleJobPhase.SCHEDULED));
      vi.spyOn(LifecycleJobRecord, 'claimTransition').mockResolvedValueOnce(true).mockResolvedValueOnce(false);

      await expect(service.resumeScheduled('job-1')).resolves.toBeUndefined();

      expect(gateBus.runGate).toHaveBeenCalled();
      expect(deprovisionOperation.dispatch).not.toHaveBeenCalled();
      expect(eventBus.emit).not.toHaveBeenCalledWith('lifecycle.dispatched', expect.anything());
    });

    it('drops a stale failure verdict when inbound resolved the job concurrently', async () => {
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(scheduledJob(LifecycleJobPhase.SCHEDULED));
      vi.spyOn(LifecycleJobRecord, 'claimTransition').mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      gateBus.runGate.mockRejectedValueOnce(new LifecycleGateRejection('not allowed'));
      const clearSpy = vi.spyOn(DeploymentRecord, 'findOneUnscoped');

      await expect(service.resumeScheduled('job-1')).resolves.toBeUndefined();

      expect(clearSpy).not.toHaveBeenCalled();
      expect(deprovisionOperation.dispatch).not.toHaveBeenCalled();
    });
  });

  describe('resumeScheduled (linked eviction)', () => {
    const evictionJob = (linkedJobId: string | null = 'incoming-1') =>
      LifecycleJobRecord.build({
        id: 'job-1',
        jobType: JobType.Deprovision,
        phase: LifecycleJobPhase.SCHEDULED,
        deviceId: 'device-1',
        deploymentId: 'dep-1',
        organizationId: 'org-1',
        performedBy: 'user-1',
        source: RequestSource.API,
        linkedJobId,
        payload: { interruptible: true, interruptionWarningTime: 300_000 },
      });
    const incomingJob = () =>
      LifecycleJobRecord.build({
        id: 'incoming-1',
        jobType: JobType.Provision,
        phase: LifecycleJobPhase.REQUESTED,
        deviceId: 'device-1',
        organizationId: 'org-2',
        performedBy: 'user-2',
        source: RequestSource.API,
        payload: { interruptible: true, interruptibleClaimId: 'claim-1', request: {} },
      });

    const arrange = () => {
      const outgoing = evictionJob();
      const incoming = incomingJob();
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockImplementation(async (id: string) =>
        id === 'incoming-1' ? incoming : outgoing,
      );
      const clearSpy = vi.spyOn(DeploymentRecord, 'clearScheduledInterruption').mockResolvedValue(undefined);
      return { outgoing, incoming, clearSpy };
    };

    it('keeps the outgoing deployment and aborts the incoming provision when the host entered maintenance', async () => {
      const { outgoing, incoming, clearSpy } = arrange();
      maintenanceGate.activeWindowMessage.mockResolvedValue('This server is under maintenance');

      await expect(service.resumeScheduled('job-1')).resolves.toBeUndefined();

      expect(maintenanceGate.activeWindowMessage).toHaveBeenCalledWith('device-1');
      expect(outgoing.data.error).toBe('This server is under maintenance');
      expect(gateBus.runGate).not.toHaveBeenCalled();
      expect(clusterNetwork.detach).not.toHaveBeenCalled();
      expect(deprovisionOperation.dispatch).not.toHaveBeenCalled();
      expect(outgoing.data.phase).toBe(LifecycleJobPhase.ABORTED);
      expect(clearSpy).toHaveBeenCalledWith('dep-1', 'org-1');
      expect(incoming.data.phase).toBe(LifecycleJobPhase.ABORTED);
      expect(client.interruptibleClaim.delete).toHaveBeenCalledWith({ where: { id: 'claim-1' } });
      expect(scheduledQueue.add).not.toHaveBeenCalled();
      expect(provisionOperation.createDeployment).not.toHaveBeenCalled();
      expect(provisionOperation.publish).not.toHaveBeenCalled();
      expect(eventBus.emit).not.toHaveBeenCalledWith('lifecycle.dispatched', expect.anything());
    });

    it('dispatches the eviction when the host is not under maintenance', async () => {
      const { outgoing, incoming } = arrange();

      await service.resumeScheduled('job-1');

      expect(maintenanceGate.activeWindowMessage).toHaveBeenCalledWith('device-1');
      expect(deprovisionOperation.dispatch).toHaveBeenCalled();
      expect(outgoing.data.phase).toBe(LifecycleJobPhase.DISPATCHED);
      expect(incoming.data.phase).toBe(LifecycleJobPhase.REQUESTED);
    });

    it('reschedules when the maintenance lookup itself fails transiently', async () => {
      const { outgoing, incoming, clearSpy } = arrange();
      maintenanceGate.activeWindowMessage.mockRejectedValue(new Error('db unreachable'));

      await expect(service.resumeScheduled('job-1')).rejects.toThrow('db unreachable');

      expect(deprovisionOperation.dispatch).not.toHaveBeenCalled();
      expect(outgoing.data.phase).toBe(LifecycleJobPhase.SCHEDULED);
      expect(incoming.data.phase).toBe(LifecycleJobPhase.REQUESTED);
      expect(clearSpy).not.toHaveBeenCalled();
    });

    it('aborts the incoming provision when the deprovision gate vetoes the eviction', async () => {
      const { outgoing, incoming } = arrange();
      gateBus.runGate.mockRejectedValueOnce(new LifecycleGateRejection('not allowed'));

      await expect(service.resumeScheduled('job-1')).resolves.toBeUndefined();

      expect(deprovisionOperation.dispatch).not.toHaveBeenCalled();
      expect(outgoing.data.phase).toBe(LifecycleJobPhase.ABORTED);
      expect(incoming.data.phase).toBe(LifecycleJobPhase.ABORTED);
      expect(client.interruptibleClaim.delete).toHaveBeenCalledWith({ where: { id: 'claim-1' } });
    });

    it('leaves a scheduled end-of-rental deprovision without a linked provision ungated', async () => {
      const job = evictionJob(null);
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
      maintenanceGate.activeWindowMessage.mockResolvedValue('This server is under maintenance');

      await service.resumeScheduled('job-1');

      expect(maintenanceGate.activeWindowMessage).not.toHaveBeenCalled();
      expect(deprovisionOperation.dispatch).toHaveBeenCalled();
    });
  });

  describe('executeInterruptibleProvision', () => {
    it('rejects interruptible takeovers until commerce billing is ready', async () => {
      await expect(
        service.executeInterruptibleProvision({
          deviceId: 'host-device',
          request: {
            deviceId: 'incoming-device',
            userId: 'incoming-user',
            organizationId: 'incoming-org',
            deploymentName: 'new-box',
            operatingSystemSlug: 'ubuntu-22',
            sshKeyIds: ['key-1'],
            diskLayouts: [],
            cloudInit: null,
            ipxeUrl: null,
            customizations: null,
            source: RequestSource.API,
          },
        }),
      ).rejects.toMatchObject({
        response: { message: reservedRollingOnlyRejectionMessage(ContractType.INTERRUPTIBLE) },
      });
      expect(client.interruptibleClaim.create).not.toHaveBeenCalled();
    });
  });

  describe('requestInterruptibleProvision', () => {
    it('rejects interruptible takeovers until commerce billing is ready', async () => {
      await expect(
        service.requestInterruptibleProvision({
          deviceId: 'host-device',
          request: {
            deviceId: 'incoming-device',
            userId: 'incoming-user',
            organizationId: 'incoming-org',
            deploymentName: 'new-box',
            operatingSystemSlug: 'ubuntu-22',
            sshKeyIds: ['key-1'],
            diskLayouts: [],
            cloudInit: null,
            ipxeUrl: null,
            customizations: null,
            source: RequestSource.API,
          },
        }),
      ).rejects.toMatchObject({
        response: { message: reservedRollingOnlyRejectionMessage(ContractType.INTERRUPTIBLE) },
      });
      expect(client.adminLifecycleRequest.create).not.toHaveBeenCalled();
      expect(client.interruptibleClaim.create).not.toHaveBeenCalled();
    });
  });

  describe('enqueueLinkedProvision', () => {
    it('enqueues a retryable start-linked-provision job keyed to the incoming job id', async () => {
      await service.enqueueLinkedProvision('incoming-1');
      const opts = scheduledQueue.add.mock.calls[0]?.[2];
      expect(opts.jobId).toBe(`${START_LINKED_PROVISION_JOB}-incoming-1`);
      expect(opts.jobId).not.toContain(':');
      expect(scheduledQueue.add).toHaveBeenCalledWith(
        START_LINKED_PROVISION_JOB,
        { jobId: 'incoming-1' },
        expect.objectContaining({
          jobId: `${START_LINKED_PROVISION_JOB}-incoming-1`,
          attempts: expect.any(Number),
          backoff: expect.objectContaining({ type: 'exponential' }),
        }),
      );
    });
  });

  describe('startLinkedProvision', () => {
    const request = {
      deviceId: 'incoming-device',
      userId: 'incoming-user',
      organizationId: 'incoming-org',
      deploymentName: 'new-box',
      operatingSystemSlug: 'ubuntu-22' as const,
      sshKeyIds: ['key-1'],
      diskLayouts: [],
      cloudInit: null,
      ipxeUrl: null,
      customizations: null,
      source: RequestSource.API,
    };

    function parkedJob(phase: LifecycleJobPhase) {
      return LifecycleJobRecord.build({
        id: 'incoming-1',
        jobType: JobType.Provision,
        phase,
        deviceId: request.deviceId,
        deploymentId: null,
        organizationId: request.organizationId,
        performedBy: request.userId,
        source: request.source,
        payload: { interruptible: true, interruptibleClaimId: 'claim-1', request },
      });
    }

    it('skips a job that is not REQUESTED (idempotent re-entry)', async () => {
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(parkedJob(LifecycleJobPhase.DISPATCHED));
      await service.startLinkedProvision('incoming-1');
      expect(provisionOperation.createDeployment).not.toHaveBeenCalled();
    });

    it('creates the deployment, runs the gate, dispatches, completes the claim, and emits', async () => {
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(parkedJob(LifecycleJobPhase.REQUESTED));

      await service.startLinkedProvision('incoming-1');

      expect(provisionOperation.assembleContextForReplay).toHaveBeenCalled();
      expect(provisionOperation.assembleContext).not.toHaveBeenCalled();
      expect(gateBus.runGate).toHaveBeenCalledWith(
        'provision.authorize',
        expect.objectContaining({
          jobId: 'incoming-1',
          deploymentId: '',
          organizationId: 'incoming-org',
          manualBilling: false,
          fromInvite: false,
          knownAccount: false,
          supplierOrganizationId: 'supplier-org-1',
        }),
      );
      expect(provisionOperation.createReservation).toHaveBeenCalledWith(expect.objectContaining(request));
      expect(provisionOperation.createDeployment).toHaveBeenCalledWith(
        expect.objectContaining(request),
        'layer-1',
        'res-1',
      );
      expect(gateBus.runGate.mock.invocationCallOrder[0]).toBeLessThan(
        provisionOperation.createReservation.mock.invocationCallOrder[0],
      );
      expect(provisionOperation.publish).toHaveBeenCalledWith(
        expect.objectContaining(request),
        'dep-1',
        ['k'],
        'incoming-1',
      );
      expect(client.interruptibleClaim.update).toHaveBeenCalledWith({
        where: { id: 'claim-1' },
        data: { status: 'Complete' },
      });
      expect(eventBus.emit).toHaveBeenCalledWith(
        'provision.started',
        expect.objectContaining({
          jobId: 'incoming-1',
          deploymentId: 'dep-1',
          internalProvision: false,
          manualBilling: false,
          billingFrequency: BillingFrequency.WEEKLY,
        }),
      );
      expect(eventBus.emit).toHaveBeenCalledWith(
        'lifecycle.dispatched',
        expect.objectContaining({ jobType: JobType.Provision, deploymentId: 'dep-1' }),
      );
    });

    it('parks a linked provision in DEFERRED while the fabric apply is pending and keeps its claim', async () => {
      const job = parkedJob(LifecycleJobPhase.REQUESTED);
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
      clusterNetwork.attach.mockResolvedValueOnce({
        pendingReason: 'waiting for the InfiniBand partition 0x1000 apply',
      });

      await service.startLinkedProvision('incoming-1');

      expect(provisionOperation.createDeployment).toHaveBeenCalled();
      expect(clusterNetwork.attach).toHaveBeenCalledWith('dep-1', request.deviceId);
      expect(provisionOperation.publish).not.toHaveBeenCalled();
      expect(job.data.phase).toBe(LifecycleJobPhase.DEFERRED);
      expect(client.interruptibleClaim.update).not.toHaveBeenCalled();
      expect(eventBus.emit).toHaveBeenCalledWith(
        'lifecycle.deferred',
        expect.objectContaining({
          jobId: 'incoming-1',
          deploymentId: 'dep-1',
          reason: 'waiting for the InfiniBand partition 0x1000 apply',
          cause: 'fabric',
        }),
      );
      expect(eventBus.emit).not.toHaveBeenCalledWith('provision.started', expect.anything());
    });

    it('releases the fabric when the hold loses its claim to a concurrent abort', async () => {
      const job = parkedJob(LifecycleJobPhase.REQUESTED);
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
      vi.spyOn(LifecycleJobRecord, 'claimTransition').mockResolvedValueOnce(true);
      vi.spyOn(LifecycleJobRecord, 'claimDeferral').mockResolvedValueOnce(false);
      clusterNetwork.attach.mockResolvedValueOnce({
        pendingReason: 'waiting for the InfiniBand partition 0x1000 apply',
      });

      await service.startLinkedProvision('incoming-1');

      expect(clusterNetwork.detach).toHaveBeenCalledWith('dep-1', request.deviceId);
      expect(provisionOperation.publish).not.toHaveBeenCalled();
      expect(eventBus.emit).not.toHaveBeenCalledWith('lifecycle.deferred', expect.anything());
    });

    it('rethrows (no abort) on a transient fabric attach failure, keeping the claim', async () => {
      const job = parkedJob(LifecycleJobPhase.REQUESTED);
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
      clusterNetwork.attach.mockRejectedValueOnce(new Error('plugin db unreachable'));

      await expect(service.startLinkedProvision('incoming-1')).rejects.toThrow('plugin db unreachable');

      expect(provisionOperation.publish).not.toHaveBeenCalled();
      expect(client.interruptibleClaim.delete).not.toHaveBeenCalled();
      expect(reservationsService.endReservation).toHaveBeenCalledWith('res-1');
    });

    it('aborts the job and releases the claim when the fabric refuses the host for good', async () => {
      const job = parkedJob(LifecycleJobPhase.REQUESTED);
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
      clusterNetwork.attach.mockRejectedValueOnce(new NotFoundException('No deployment dep-1 found'));

      await expect(service.startLinkedProvision('incoming-1')).resolves.toBeUndefined();

      expect(job.data.phase).toBe(LifecycleJobPhase.ABORTED);
      expect(provisionOperation.publish).not.toHaveBeenCalled();
      expect(client.interruptibleClaim.delete).toHaveBeenCalledWith({ where: { id: 'claim-1' } });
      expect(reservationsService.endReservation).toHaveBeenCalledWith('res-1');
      expect(eventBus.emit).toHaveBeenCalledWith(
        'provision.failed',
        expect.objectContaining({ jobId: 'incoming-1', deploymentId: 'dep-1' }),
      );
    });

    it('threads a missing device supplier onto the authorize gate payload', async () => {
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(parkedJob(LifecycleJobPhase.REQUESTED));
      provisionOperation.assembleContextForReplay.mockResolvedValueOnce({
        baseLayerId: 'layer-1',
        pubkeys: ['k'],
        supplierOrganizationId: null,
      });

      await service.startLinkedProvision('incoming-1');

      expect(gateBus.runGate).toHaveBeenCalledWith(
        'provision.authorize',
        expect.objectContaining({ supplierOrganizationId: null }),
      );
    });

    it('cedes without provisioning when the job leaves REQUESTED concurrently', async () => {
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(parkedJob(LifecycleJobPhase.REQUESTED));
      client.lifecycleJob.updateMany.mockReturnValueOnce({ count: 0 });

      await service.startLinkedProvision('incoming-1');

      expect(provisionOperation.createDeployment).not.toHaveBeenCalled();
      expect(gateBus.runGate).not.toHaveBeenCalled();
    });

    it('cedes without provisioning when the job leaves REQUESTED during the gates', async () => {
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(parkedJob(LifecycleJobPhase.REQUESTED));
      vi.spyOn(LifecycleJobRecord, 'claimTransition').mockResolvedValue(false);

      await service.startLinkedProvision('incoming-1');

      expect(provisionOperation.createReservation).not.toHaveBeenCalled();
      expect(provisionOperation.publish).not.toHaveBeenCalled();
      expect(client.interruptibleClaim.delete).not.toHaveBeenCalled();
      expect(deviceClaim.release).toHaveBeenCalledWith(request.deviceId, 'claim-1');
    });

    it('leaves the job REQUESTED for the next attempt while another request holds the server', async () => {
      const job = parkedJob(LifecycleJobPhase.REQUESTED);
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
      await deviceClaim.acquire(request.deviceId);

      await expect(service.startLinkedProvision('incoming-1')).rejects.toBeInstanceOf(ConflictException);

      expect(job.data.phase).toBe(LifecycleJobPhase.REQUESTED);
      expect(provisionOperation.createReservation).not.toHaveBeenCalled();
      expect(client.interruptibleClaim.delete).not.toHaveBeenCalled();
      expect(deviceClaim.release).not.toHaveBeenCalled();
      expect(eventBus.emit).not.toHaveBeenCalled();
    });

    it.each([
      ['another request still holds the server', async () => void (await deviceClaim.acquire(request.deviceId))],
      ['a deprovision is still in flight', async () => void vi.spyOn(LifecycleJobRecord, 'findOneUnscoped').mockResolvedValueOnce(parkedJob(LifecycleJobPhase.RUNNING))],
    ])('aborts and releases the claim on the final attempt when %s', async (_case, occupy) => {
      const job = parkedJob(LifecycleJobPhase.REQUESTED);
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
      await occupy();

      await expect(service.startLinkedProvision('incoming-1', { finalAttempt: true })).resolves.toBeUndefined();

      expect(job.data.phase).toBe(LifecycleJobPhase.ABORTED);
      expect(provisionOperation.createReservation).not.toHaveBeenCalled();
      expect(client.interruptibleClaim.delete).toHaveBeenCalledWith({ where: { id: 'claim-1' } });
      expect(eventBus.emit).toHaveBeenCalledWith('lifecycle.failed', expect.objectContaining({ jobId: 'incoming-1' }));
      expect(eventBus.emit).not.toHaveBeenCalledWith('provision.failed', expect.anything());
    });

    it('checks the server again under the claim, creates the rental there and releases before it publishes', async () => {
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(parkedJob(LifecycleJobPhase.REQUESTED));

      await service.startLinkedProvision('incoming-1');

      const order = [
        gateBus.runGate.mock.invocationCallOrder[0],
        deviceClaim.acquireWithin.mock.invocationCallOrder[0],
        provisionOperation.assembleContextForReplay.mock.invocationCallOrder[1],
        client.lifecycleJob.findFirst.mock.invocationCallOrder[0],
        provisionOperation.createReservation.mock.invocationCallOrder[0],
        provisionOperation.createDeployment.mock.invocationCallOrder[0],
        deviceClaim.release.mock.invocationCallOrder[0],
        provisionOperation.publish.mock.invocationCallOrder[0],
      ];
      expect(order).toEqual([...order].sort((a, b) => a - b));
    });

    it.each([
      ['the second check finds the server taken', () => provisionOperation.assembleContextForReplay.mockResolvedValueOnce({ baseLayerId: 'layer-1', pubkeys: ['k'], supplierOrganizationId: null }).mockRejectedValueOnce(new NotFoundException('taken'))],
      ['the reservation fails', () => provisionOperation.createReservation.mockRejectedValueOnce(new BadRequestException('no price'))],
      ['the deployment fails', () => provisionOperation.createDeployment.mockRejectedValueOnce(new BadRequestException('name taken'))],
    ])('releases the device claim and the takeover claim when %s', async (_case, fail) => {
      const job = parkedJob(LifecycleJobPhase.REQUESTED);
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
      fail();

      await service.startLinkedProvision('incoming-1');

      expect(job.data.phase).toBe(LifecycleJobPhase.ABORTED);
      expect(deviceClaim.release).toHaveBeenCalledWith(request.deviceId, 'claim-1');
      expect(client.interruptibleClaim.delete).toHaveBeenCalledWith({ where: { id: 'claim-1' } });
    });

    it('releases only a pending takeover claim for a job that ended elsewhere', async () => {
      await service.releaseTakeoverClaim({ interruptibleClaimId: 'claim-1' });
      await service.releaseTakeoverClaim({ request });

      expect(client.interruptibleClaim.deleteMany.mock.calls).toEqual([
        [{ where: { id: 'claim-1', status: 'Pending' } }],
      ]);
    });

    it('aborts the job and releases the claim on a permanent gate veto without creating a reservation or deployment', async () => {
      const job = parkedJob(LifecycleJobPhase.REQUESTED);
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
      gateBus.runGate.mockRejectedValueOnce(new LifecycleGateRejection('not allowed'));

      await expect(service.startLinkedProvision('incoming-1')).resolves.toBeUndefined();

      expect(provisionOperation.createReservation).not.toHaveBeenCalled();
      expect(provisionOperation.createDeployment).not.toHaveBeenCalled();
      expect(provisionOperation.publish).not.toHaveBeenCalled();
      expect(client.interruptibleClaim.delete).toHaveBeenCalledWith({ where: { id: 'claim-1' } });
      expect(job.data.phase).toBe(LifecycleJobPhase.ABORTED);
      expect(eventBus.emit).not.toHaveBeenCalledWith('provision.failed', expect.anything());
    });

    it('rethrows (no abort) on a transient zone-controller enqueue failure', async () => {
      const job = parkedJob(LifecycleJobPhase.REQUESTED);
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
      provisionOperation.publish.mockRejectedValueOnce(new Error('zone controller unreachable'));

      await expect(service.startLinkedProvision('incoming-1')).rejects.toThrow('zone controller unreachable');

      expect(client.interruptibleClaim.delete).not.toHaveBeenCalled();
    });

    it('aborts the job on a permanent assembleContextForReplay failure (no reservation/deployment created)', async () => {
      const job = parkedJob(LifecycleJobPhase.REQUESTED);
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
      provisionOperation.assembleContextForReplay.mockRejectedValueOnce(new BadRequestException('invalid context'));

      await expect(service.startLinkedProvision('incoming-1')).resolves.toBeUndefined();

      expect(job.data.phase).toBe(LifecycleJobPhase.ABORTED);
      expect(client.interruptibleClaim.delete).toHaveBeenCalledWith({ where: { id: 'claim-1' } });
      expect(provisionOperation.createReservation).not.toHaveBeenCalled();
      expect(provisionOperation.createDeployment).not.toHaveBeenCalled();
      expect(gateBus.runGate).not.toHaveBeenCalled();
      expect(provisionOperation.publish).not.toHaveBeenCalled();
    });

    it('rethrows on a transient assembleContextForReplay failure (claim left intact for retry)', async () => {
      const job = parkedJob(LifecycleJobPhase.REQUESTED);
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
      provisionOperation.assembleContextForReplay.mockRejectedValueOnce(new Error('database unavailable'));

      await expect(service.startLinkedProvision('incoming-1')).rejects.toThrow('database unavailable');

      expect(client.interruptibleClaim.delete).not.toHaveBeenCalled();
      expect(provisionOperation.createReservation).not.toHaveBeenCalled();
      expect(provisionOperation.createDeployment).not.toHaveBeenCalled();
    });

    it('claims DEFERRED with the deferring plugin when a gate parks the linked provision', async () => {
      const job = parkedJob(LifecycleJobPhase.REQUESTED);
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
      gateBus.runGate.mockRejectedValueOnce(new AttributedGateDeferral('pending operator approval', 'operator-hub'));

      await service.startLinkedProvision('incoming-1');

      expect(client.lifecycleJob.updateMany).toHaveBeenCalledWith({
        where: { id: 'incoming-1', phase: LifecycleJobPhase.AUTHORIZING },
        data: { phase: LifecycleJobPhase.DEFERRED, deferredBy: 'operator-hub' },
      });
      expect(job.data.deferredBy).toBe('operator-hub');
      expect(eventBus.emit).toHaveBeenCalledWith(
        'lifecycle.deferred',
        expect.objectContaining({ jobId: 'incoming-1', cause: 'gate', deferredBy: 'operator-hub' }),
      );
    });

    it('parks the linked provision in DEFERRED on a gate deferral, holding the claim and reservation', async () => {
      const job = parkedJob(LifecycleJobPhase.REQUESTED);
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
      gateBus.runGate.mockRejectedValueOnce(new LifecycleGateDeferral('pending operator approval'));

      await expect(service.startLinkedProvision('incoming-1')).resolves.toBeUndefined();

      expect(provisionOperation.publish).not.toHaveBeenCalled();
      expect(client.interruptibleClaim.delete).not.toHaveBeenCalled();
      expect(reservationsService.endReservation).not.toHaveBeenCalled();
      expect(job.data.phase).toBe(LifecycleJobPhase.DEFERRED);
      expect(eventBus.emit).toHaveBeenCalledWith(
        'lifecycle.deferred',
        expect.objectContaining({ jobId: 'incoming-1', deploymentId: 'dep-1', reason: 'pending operator approval' }),
      );
    });
  });

  describe('abortLinkedProvision', () => {
    const linkedDeferredJob = () =>
      LifecycleJobRecord.build({
        id: 'incoming-1',
        jobType: JobType.Provision,
        phase: LifecycleJobPhase.DEFERRED,
        deviceId: 'incoming-device',
        deploymentId: 'dep-1',
        organizationId: 'incoming-org',
        performedBy: 'incoming-user',
        source: RequestSource.API,
        payload: { interruptible: true, interruptibleClaimId: 'claim-1' },
      });

    it('aborts a DEFERRED linked provision, compensates the deployment, and releases the claim', async () => {
      const job = linkedDeferredJob();
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
      vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue({
        data: { reservationId: 'res-1' },
      } as unknown as Awaited<ReturnType<typeof DeploymentRecord.findOneUnscoped>>);

      await service.abortLinkedProvision('incoming-1', 'eviction failed');

      expect(job.data.phase).toBe(LifecycleJobPhase.ABORTED);
      expect(client.interruptibleClaim.delete).toHaveBeenCalledWith({ where: { id: 'claim-1' } });
      expect(reservationsService.endReservation).toHaveBeenCalledWith('res-1');
      expect(eventBus.emit).toHaveBeenCalledWith(
        'provision.failed',
        expect.objectContaining({ deploymentId: 'dep-1' }),
      );
    });
  });

  describe('runSystem', () => {
    const dispatch = vi.fn().mockResolvedValue(undefined);

    it('records an actorless SYSTEM job and walks it REQUESTED → AUTHORIZING → DISPATCHED', async () => {
      const job = await service.runSystem({
        jobType: JobType.InventoryCollection,
        deviceId: 'device-1',
        zoneId: 'zone-1',
        source: 'cron',
        dispatch,
      });

      expect(client.lifecycleJob.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            jobType: JobType.InventoryCollection,
            phase: LifecycleJobPhase.REQUESTED,
            deviceId: 'device-1',
            deploymentId: null,
            organizationId: null,
            performedBy: null,
            source: RequestSource.SYSTEM,
            payload: { source: 'cron', zoneId: 'zone-1' },
          }),
        }),
      );
      expect(dispatch).toHaveBeenCalledWith('job-1');
      expect(job.data.id).toBe('job-1');
      expect(job.data.phase).toBe(LifecycleJobPhase.DISPATCHED);
      expect(gateBus.runGate).not.toHaveBeenCalled();
      expect(watchdogQueue.add).not.toHaveBeenCalled();
      expect(eventBus.emit).not.toHaveBeenCalled();
    });

    it('fails the job and rethrows when the dispatch is refused', async () => {
      dispatch.mockRejectedValueOnce(new Error('queue down'));

      await expect(
        service.runSystem({
          jobType: JobType.Benchmarks,
          deviceId: 'device-1',
          zoneId: 'zone-1',
          source: 'discovery',
          dispatch,
        }),
      ).rejects.toThrow('queue down');

      expect(client.lifecycleJob.update).toHaveBeenLastCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ phase: LifecycleJobPhase.FAILED, error: 'queue down' }),
        }),
      );
      expect(eventBus.emit.mock.calls).toEqual([
        [
          'lifecycle.failed',
          expect.objectContaining({ jobType: JobType.Benchmarks, aborted: false, error: 'queue down' }),
        ],
      ]);
    });
  });

  describe('per-device claim', () => {
    const provisionInput = {
      deviceId: 'device-1',
      userId: 'user-1',
      organizationId: 'org-1',
      deploymentName: 'my-box',
      operatingSystemSlug: 'ubuntu-22' as const,
      sshKeyIds: ['key-1'],
      diskLayouts: [],
      cloudInit: null,
      ipxeUrl: null,
      customizations: null,
      source: RequestSource.API,
    };

    it('accepts exactly one of two provisions sent together for the same device and enqueues one saga', async () => {
      let releasePublish = (): void => undefined;
      provisionOperation.publish.mockImplementationOnce(
        () => new Promise<void>((resolve) => (releasePublish = resolve)),
      );

      const settled = Promise.allSettled([
        service.requestProvision(provisionInput),
        service.requestProvision(provisionInput),
      ]);
      await vi.waitFor(() => expect(provisionOperation.publish).toHaveBeenCalledTimes(1));
      releasePublish();
      const [first, second] = await settled;

      expect(first).toMatchObject({ status: 'fulfilled', value: { data: { phase: LifecycleJobPhase.DISPATCHED } } });
      expect(second).toMatchObject({ status: 'rejected', reason: expect.any(ConflictException) });

      expect(client.lifecycleJob.create).toHaveBeenCalledTimes(1);
      expect(provisionOperation.createReservation).toHaveBeenCalledTimes(1);
      expect(provisionOperation.createDeployment).toHaveBeenCalledTimes(1);
      expect(provisionOperation.publish).toHaveBeenCalledTimes(1);
    });

    it('refuses before any job, reservation or deployment write', async () => {
      await deviceClaim.acquire('device-1');

      await expect(service.requestProvision(provisionInput)).rejects.toThrow(
        'Another lifecycle request for this server is still being processed',
      );
      await expect(
        service.requestReboot({ deviceId: 'device-1', userId: 'u', organizationId: 'o', source: RequestSource.UI }),
      ).rejects.toBeInstanceOf(ConflictException);

      expect(client.lifecycleJob.create).not.toHaveBeenCalled();
      expect(provisionOperation.createReservation).not.toHaveBeenCalled();
      expect(provisionOperation.createDeployment).not.toHaveBeenCalled();
      expect(rebootOperation.dispatch).not.toHaveBeenCalled();
    });

    it('releases the claim after a request finishes so the next one is accepted', async () => {
      await service.requestProvision(provisionInput);
      const next = await service.requestReboot({
        deviceId: 'device-1',
        userId: 'u',
        organizationId: 'o',
        source: RequestSource.UI,
      });

      expect(next.data.phase).toBe(LifecycleJobPhase.DISPATCHED);
      expect(deviceClaim.release).toHaveBeenCalledWith('device-1', 'claim-1');
    });

    it('releases the claim when the dispatch fails', async () => {
      rebootOperation.dispatch.mockRejectedValueOnce(new Error('queue down'));
      const reboot = { deviceId: 'device-1', userId: 'u', organizationId: 'o', source: RequestSource.UI };

      await expect(service.requestReboot(reboot)).rejects.toThrow('queue down');
      await expect(service.requestReboot(reboot)).resolves.toMatchObject({
        data: { phase: LifecycleJobPhase.DISPATCHED },
      });
    });

    it('does not hold other devices', async () => {
      await deviceClaim.acquire('device-2');

      await expect(service.requestProvision(provisionInput)).resolves.toMatchObject({
        data: { phase: LifecycleJobPhase.DISPATCHED },
      });
    });

    it('refuses a maintenance window before taking the claim, so the device is left unclaimed', async () => {
      maintenanceGate.assertDeviceNotUnderMaintenance.mockRejectedValueOnce(
        new ConflictException('This server is under maintenance'),
      );

      await expect(service.requestProvision(provisionInput)).rejects.toThrow('This server is under maintenance');

      expect(deviceClaim.acquire).not.toHaveBeenCalled();
    });

    it('does not apply to system jobs', async () => {
      await deviceClaim.acquire('device-1');
      const dispatch = vi.fn().mockResolvedValue(undefined);

      await service.runSystem({
        jobType: JobType.Benchmarks,
        deviceId: 'device-1',
        zoneId: 'zone-1',
        source: 'discovery',
        dispatch,
      });

      expect(dispatch).toHaveBeenCalledTimes(1);
    });
  });

  describe('zone-controller saga guard', () => {
    const ZONE_ID = 'zone-1';
    const DEVICE_ID = 'device-1';
    const provisionInput = {
      deviceId: DEVICE_ID,
      userId: 'user-1',
      organizationId: 'org-1',
      deploymentName: 'my-box',
      operatingSystemSlug: 'ubuntu-22' as const,
      sshKeyIds: ['key-1'],
      diskLayouts: [],
      cloudInit: null,
      ipxeUrl: null,
      customizations: null,
      source: RequestSource.API,
    };
    const owned = { deviceId: DEVICE_ID, userId: 'user-1', organizationId: 'org-1', source: RequestSource.API };

    const entrypoints: Array<[string, () => Promise<unknown>]> = [
      ['requestReboot', () => service.requestReboot(owned)],
      ['requestPowerControl', () => service.requestPowerControl({ ...owned, operation: 'off' })],
      ['requestProvision', () => service.requestProvision(provisionInput)],
      ['requestProvisionAsOperator', () => service.requestProvisionAsOperator(provisionInput)],
      ['requestReprovision', () => service.requestReprovision(provisionInput)],
      ['requestDeprovision', () => service.requestDeprovision(owned)],
      [
        'requestDeprovisionWithoutDeployment',
        () =>
          service.requestDeprovisionWithoutDeployment({
            deviceId: DEVICE_ID,
            userId: 'user-1',
            source: RequestSource.API,
          }),
      ],
    ];

    const dispatchMocks = () => [
      rebootOperation.dispatch,
      powerControlOperation.dispatch,
      deprovisionOperation.dispatch,
      deprovisionOperation.dispatchWithoutDeployment,
      reprovisionOperation.dispatch,
      provisionOperation.publish,
    ];

    beforeEach(() => {
      vi.spyOn(DeploymentRecord, 'findAggregateUnscoped').mockResolvedValue(null);
      deviceContext.getDeviceZoneId.mockResolvedValue(ZONE_ID);
    });

    it.each(entrypoints)('%s refuses with 409 before any write while a lock saga is live', async (_name, call) => {
      zctrlQueue.findLiveDeviceLockSaga.mockResolvedValue('power_off');

      const error = await call().catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ConflictException);
      expect(error).toMatchObject({
        message: 'A previous power off is still running on this server. Try again once it has finished.',
      });
      expect(deviceContext.getDeviceZoneId).toHaveBeenCalledWith(DEVICE_ID);
      expect(zctrlQueue.findLiveDeviceLockSaga).toHaveBeenCalledWith(ZONE_ID, DEVICE_ID);
      expect(client.lifecycleJob.create).not.toHaveBeenCalled();
      expect(provisionOperation.createReservation).not.toHaveBeenCalled();
      for (const dispatch of dispatchMocks()) expect(dispatch).not.toHaveBeenCalled();
    });

    it.each(entrypoints)('%s proceeds when no lock saga is live', async (_name, call) => {
      await call();

      expect(deviceContext.getDeviceZoneId).toHaveBeenCalledWith(DEVICE_ID);
      expect(zctrlQueue.findLiveDeviceLockSaga).toHaveBeenCalledWith(ZONE_ID, DEVICE_ID);
      expect(client.lifecycleJob.create).toHaveBeenCalledTimes(1);
    });

    it.each(entrypoints)('%s skips the queue read when the device has no zone', async (_name, call) => {
      deviceContext.getDeviceZoneId.mockResolvedValue(null);

      await call();

      expect(zctrlQueue.findLiveDeviceLockSaga).not.toHaveBeenCalled();
      expect(client.lifecycleJob.create).toHaveBeenCalledTimes(1);
    });
  });
});
