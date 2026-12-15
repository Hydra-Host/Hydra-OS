import { PLUGIN_EVENT_BUS, type ClusterNetworkProvider } from '@hydrahost/plugin-sdk';
import { getQueueToken } from '@nestjs/bullmq';
import { HttpException, HttpStatus } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ActiveRecordRegistry } from '@repo/active-record';
import { LifecycleJobPhase, RequestSource } from '@repo/database';
import { LIFECYCLE_SCHEDULED_QUEUE, LIFECYCLE_WATCHDOG_QUEUE, POWER_WATCHDOG_JOB } from '@repo/lifecycle';
import { DeviceTokensService } from 'src/device-tokens/device-tokens.service';
import { NotificationPublisherService } from 'src/notifications/notification-publisher.service';
import { HOST_CONTRACT_REGISTRY } from 'src/plugin-host/host-contract-registry';
import { HostPluginGateBus } from 'src/plugin-host/host-plugin-gate-bus';
import { PrismaClient } from 'src/prisma/prisma.client';
import { ReservationsService } from 'src/reservations/reservations.service';
import { DeviceContextService } from 'src/zctrl/device-context.service';
import { DeviceRecordPublisher } from 'src/zctrl/device-record/device-record-publisher.service';
import { ZctrlQueueService } from 'src/zctrl/queue/zctrl-queue.service';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClusterNetworkService } from '../cluster-network.service';
import { DeviceLifecycleClaim } from '../device-lifecycle-claim';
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
  const saves: Array<Record<string, unknown>> = [];
  return {
    saves,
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
        saves.push({ ...args.data });
        return row;
      }),
      updateMany: vi.fn((args: { data: Record<string, unknown> }) => {
        row = { ...row, ...args.data, updatedAt: new Date() };
        saves.push({ ...args.data });
        return { count: 1 };
      }),
    },
    interruptibleClaim: {
      create: vi.fn().mockResolvedValue({ id: 'claim-1' }),
      update: vi.fn().mockResolvedValue({ id: 'claim-1' }),
      delete: vi.fn().mockResolvedValue({ id: 'claim-1' }),
    },
    adminLifecycleRequest: {
      create: vi.fn().mockResolvedValue({ id: 'request-1' }),
    },
    server: {
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
  };
}

// A provider 409 reaches the route verbatim: requestDeprovision rejects, the job records FAILED, the wipe is never dispatched.
describe('LifecycleService.requestDeprovision when the VPC unassign throws the 409', () => {
  const MESSAGE = 'Zone zone-1 has no prefix tagged default-host-primary; add one and retry End Rental.';

  const eventBus = { emit: vi.fn(), on: vi.fn(), off: vi.fn() };
  const gateBus = { runGate: vi.fn().mockResolvedValue(undefined), register: vi.fn(), markFailClosed: vi.fn() };
  const rebootOperation = { dispatch: vi.fn().mockResolvedValue(undefined) };
  const powerControlOperation = { dispatch: vi.fn().mockResolvedValue(undefined) };
  const deprovisionOperation = {
    assembleContext: vi.fn().mockResolvedValue({ deploymentId: 'dep-1' }),
    dispatch: vi.fn().mockResolvedValue(undefined),
  };
  const reprovisionOperation = { assembleContext: vi.fn(), dispatch: vi.fn() };
  const provisionOperation = { assembleContext: vi.fn(), dispatch: vi.fn() };
  const reservationsService = { endReservation: vi.fn().mockResolvedValue(undefined) };
  const clusterNetwork = { attach: vi.fn(), detach: vi.fn() };
  const maintenanceGate = {
    assertDeviceNotUnderMaintenance: vi.fn().mockResolvedValue(undefined),
    activeWindowMessage: vi.fn().mockResolvedValue(null),
  };
  const zctrlQueue = { findLiveDeviceLockSaga: vi.fn().mockResolvedValue(null) };
  const deviceContext = { getDeviceZoneId: vi.fn().mockResolvedValue(null) };
  const deviceClaim = { acquire: vi.fn().mockResolvedValue('claim-1'), release: vi.fn().mockResolvedValue(undefined) };
  const scheduledQueue = { add: vi.fn().mockResolvedValue({ id: 'bull-1' }) };
  const watchdogQueue = { add: vi.fn().mockResolvedValue({ id: 'bull-2' }) };
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

  let service: LifecycleService;
  let client: ReturnType<typeof makeMockClient>;

  beforeEach(async () => {
    vi.clearAllMocks();
    gateBus.runGate.mockResolvedValue(undefined);
    maintenanceGate.assertDeviceNotUnderMaintenance.mockResolvedValue(undefined);
    zctrlQueue.findLiveDeviceLockSaga.mockResolvedValue(null);
    deviceClaim.acquire.mockResolvedValue('claim-1');
    deviceClaim.release.mockResolvedValue(undefined);
    deprovisionOperation.assembleContext.mockResolvedValue({ deploymentId: 'dep-1' });
    deprovisionOperation.dispatch.mockResolvedValue(undefined);
    clusterNetwork.detach.mockRejectedValue(new HttpException(MESSAGE, HttpStatus.CONFLICT));
    client = makeMockClient();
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
        { provide: getQueueToken(LIFECYCLE_SCHEDULED_QUEUE), useValue: scheduledQueue },
        { provide: getQueueToken(LIFECYCLE_WATCHDOG_QUEUE), useValue: watchdogQueue },
        { provide: MaintenanceGateService, useValue: maintenanceGate },
        { provide: ZctrlQueueService, useValue: zctrlQueue },
        { provide: DeviceContextService, useValue: deviceContext },
        { provide: DeviceLifecycleClaim, useValue: deviceClaim },
        { provide: DeviceTokensService, useValue: {} },
        { provide: NotificationPublisherService, useValue: { clearHref: vi.fn() } },
        { provide: DeviceRecordPublisher, useValue: {} },
        { provide: 'LoggerServiceLifecycleService', useValue: logger },
      ],
    }).compile();
    service = moduleRef.get(LifecycleService);
  });

  afterEach(() => {
    ActiveRecordRegistry.configureForTest(null, null);
  });

  it('rethrows the 409 verbatim, keeps the deployment open and records the job failed', async () => {
    const error = await service
      .requestDeprovision({
        deviceId: 'device-1',
        userId: 'user-1',
        organizationId: 'org-1',
        source: RequestSource.API,
      })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(HttpException);
    expect(error).toMatchObject({ status: HttpStatus.CONFLICT, message: MESSAGE });

    expect(deprovisionOperation.dispatch).not.toHaveBeenCalled();
    expect(eventBus.emit).not.toHaveBeenCalledWith('lifecycle.dispatched', expect.anything());
    expect(scheduledQueue.add).not.toHaveBeenCalledWith(POWER_WATCHDOG_JOB, expect.anything(), expect.anything());

    const lastSave = client.saves[client.saves.length - 1];
    expect(lastSave).toEqual(expect.objectContaining({ phase: LifecycleJobPhase.FAILED, error: MESSAGE }));
  });

  it('delivers the provider 409 through the real ClusterNetworkService', async () => {
    const refusingProvider: ClusterNetworkProvider = {
      provider: 'netris',
      attach: vi.fn(),
      detach: vi.fn().mockRejectedValue(new HttpException(MESSAGE, HttpStatus.CONFLICT)),
    };
    const contracts = {
      provider: () => undefined,
      get: () => undefined,
      all: () => [],
      choose: () => ({ status: 'chosen', pluginId: 'netris', implementation: refusingProvider }),
    };
    const prisma = {
      device: {
        findUnique: vi.fn().mockResolvedValue({
          zoneId: 'zone-1',
          zone: { networkType: 'VPC' },
          server: { vpcCapable: true },
        }),
      },
      deployment: { findUnique: vi.fn().mockResolvedValue({ customerId: 'org-1' }) },
      clusterDeployment: { findFirst: vi.fn().mockResolvedValue({ cluster: { provider: 'netris' } }) },
    };
    client = makeMockClient();
    ActiveRecordRegistry.configureForTest(client, null);
    const moduleRef = await Test.createTestingModule({
      providers: [
        LifecycleService,
        ClusterNetworkService,
        { provide: PLUGIN_EVENT_BUS, useValue: eventBus },
        { provide: HostPluginGateBus, useValue: gateBus },
        { provide: RebootOperation, useValue: rebootOperation },
        { provide: PowerControlOperation, useValue: powerControlOperation },
        { provide: DeprovisionOperation, useValue: deprovisionOperation },
        { provide: ReprovisionOperation, useValue: reprovisionOperation },
        { provide: ProvisionOperation, useValue: provisionOperation },
        { provide: ReservationsService, useValue: reservationsService },
        { provide: PrismaClient, useValue: prisma },
        { provide: HOST_CONTRACT_REGISTRY, useValue: contracts },
        { provide: getQueueToken(LIFECYCLE_SCHEDULED_QUEUE), useValue: scheduledQueue },
        { provide: getQueueToken(LIFECYCLE_WATCHDOG_QUEUE), useValue: watchdogQueue },
        { provide: MaintenanceGateService, useValue: maintenanceGate },
        { provide: ZctrlQueueService, useValue: zctrlQueue },
        { provide: DeviceContextService, useValue: deviceContext },
        { provide: DeviceLifecycleClaim, useValue: deviceClaim },
        { provide: DeviceTokensService, useValue: {} },
        { provide: NotificationPublisherService, useValue: { clearHref: vi.fn() } },
        { provide: DeviceRecordPublisher, useValue: {} },
        { provide: 'LoggerServiceLifecycleService', useValue: logger },
        { provide: 'LoggerServiceClusterNetworkService', useValue: logger },
      ],
    }).compile();
    const realService = moduleRef.get(LifecycleService);

    const error = await realService
      .requestDeprovision({
        deviceId: 'device-1',
        userId: 'user-1',
        organizationId: 'org-1',
        source: RequestSource.API,
      })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(HttpException);
    expect(error).toMatchObject({ status: HttpStatus.CONFLICT, message: MESSAGE });
    expect(deprovisionOperation.dispatch).not.toHaveBeenCalled();

    const lastSave = client.saves[client.saves.length - 1];
    expect(lastSave).toEqual(expect.objectContaining({ phase: LifecycleJobPhase.FAILED, error: MESSAGE }));
  });
});
