// Verifies a normal reprovision refused at dispatch because its active rental ended or moved
// emits lifecycle.failed only and never notifies the old customer, while real dispatch errors still notify.
import { PLUGIN_EVENT_BUS } from '@hydrahost/plugin-sdk';
import { getQueueToken } from '@nestjs/bullmq';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test } from '@nestjs/testing';
import { ActiveRecordRegistry } from '@repo/active-record';
import { BillingFrequency, JobType, LayerKind, RequestSource } from '@repo/database';
import { LIFECYCLE_SCHEDULED_QUEUE, LIFECYCLE_WATCHDOG_QUEUE } from '@repo/lifecycle';
import { DeploymentRecord } from 'src/deployments/deployment.record';
import { DeviceTokensService } from 'src/device-tokens/device-tokens.service';
import { NotificationPublisherService } from 'src/notifications/notification-publisher.service';
import { HostPluginEventBus } from 'src/plugin-host/host-plugin-event-bus';
import { HostPluginGateBus } from 'src/plugin-host/host-plugin-gate-bus';
import { ProvisionValidatorService } from 'src/provision/processors';
import { ReservationsService } from 'src/reservations/reservations.service';
import { DeviceContextService } from 'src/zctrl/device-context.service';
import { DeviceRecordPublisher } from 'src/zctrl/device-record/device-record-publisher.service';
import { ZctrlQueueService } from 'src/zctrl/queue/zctrl-queue.service';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClusterNetworkService } from '../cluster-network.service';
import { DeviceLifecycleClaim } from '../device-lifecycle-claim';
import { LifecycleRepository } from '../lifecycle.repository';
import { LifecycleService } from '../lifecycle.service';
import { MaintenanceGateService } from '../maintenance-gate.service';
import { ProvisionOutcomeNotificationObserver } from '../observers/provision-outcome-notification.observer';
import { DeprovisionOperation } from '../operations/deprovision.operation';
import { PowerControlOperation } from '../operations/power-control.operation';
import { ProvisionDispatcher } from '../operations/provision-dispatch';
import { ProvisionOperation } from '../operations/provision.operation';
import { RebootOperation } from '../operations/reboot.operation';
import { ReprovisionOperation, type ReprovisionRequest } from '../operations/reprovision.operation';

interface FakeDeploymentRow {
  id: string;
  nickname: string;
  customIpxeScript: boolean;
  startDate: Date;
  endDate: Date | null;
  createdAt: Date;
  updatedAt: Date | null;
  type: string;
  serverId: string;
  reservationId: string | null;
  scheduledInterruptionTime: Date | null;
  isLocked: boolean;
  diskEncryptionEnabled: boolean;
  deployerId: string;
  customerId: string;
  baseLayerId: string | null;
  rescueLayerId: string | null;
  deploymentProjectId: string | null;
  deployer: { id: string };
  server: { deviceId: string; device: { name: string } };
}

function makeDeploymentRow(overrides: Partial<FakeDeploymentRow> = {}): FakeDeploymentRow {
  const now = new Date();
  return {
    id: 'dep-old',
    nickname: 'old-box',
    customIpxeScript: false,
    startDate: now,
    endDate: null,
    createdAt: now,
    updatedAt: now,
    type: 'BAREMETAL',
    serverId: 'server-1',
    reservationId: null,
    scheduledInterruptionTime: null,
    isLocked: false,
    diskEncryptionEnabled: false,
    deployerId: 'old-customer-user',
    customerId: 'org-old',
    baseLayerId: 'layer-1',
    rescueLayerId: null,
    deploymentProjectId: null,
    deployer: { id: 'old-customer-user' },
    server: { deviceId: 'device-1', device: { name: 'host-1' } },
    ...overrides,
  };
}

function makeMockClient(deployments: FakeDeploymentRow[]) {
  let jobRow: Record<string, unknown> = {};
  let nextJobId = 0;

  const matchesWhere = (row: FakeDeploymentRow, where: Record<string, unknown> = {}): boolean => {
    if ('id' in where && row.id !== where.id) return false;
    if ('endDate' in where && where.endDate === null && row.endDate !== null) return false;
    if ('customerId' in where && row.customerId !== where.customerId) return false;
    const serverWhere = where.server;
    if (
      typeof serverWhere === 'object' &&
      serverWhere !== null &&
      'deviceId' in serverWhere &&
      row.server.deviceId !== serverWhere.deviceId
    ) {
      return false;
    }
    return true;
  };

  return {
    lifecycleJob: {
      create: vi.fn((args: { data: Record<string, unknown> }) => {
        jobRow = {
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
        return jobRow;
      }),
      update: vi.fn((args: { data: Record<string, unknown> }) => {
        jobRow = { ...jobRow, ...args.data, updatedAt: new Date() };
        return jobRow;
      }),
      updateMany: vi.fn((args: { data: Record<string, unknown> }) => {
        jobRow = { ...jobRow, ...args.data, updatedAt: new Date() };
        return { count: 1 };
      }),
      findFirst: vi.fn().mockResolvedValue(null),
    },
    deployment: {
      findFirst: vi.fn((args: { where?: Record<string, unknown> }) => {
        return deployments.find((row) => matchesWhere(row, args.where)) ?? null;
      }),
      update: vi.fn((args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const row = deployments.find((entry) => matchesWhere(entry, args.where));
        if (!row) throw new Error('deployment not found in mock');
        Object.assign(row, args.data, { updatedAt: new Date() });
        return row;
      }),
      updateMany: vi.fn((args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const matching = deployments.filter((entry) => matchesWhere(entry, args.where));
        for (const row of matching) Object.assign(row, args.data, { updatedAt: new Date() });
        return { count: matching.length };
      }),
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

function makeReprovisionInput(): ReprovisionRequest {
  return {
    deviceId: 'device-1',
    userId: 'user-1',
    organizationId: 'org-old',
    deploymentName: 'rebuilt-box',
    operatingSystemSlug: 'ubuntu-22',
    sshKeyIds: ['key-1'],
    diskLayouts: [],
    cloudInit: null,
    ipxeUrl: null,
    customizations: null,
    source: RequestSource.API,
  };
}

async function flushObserverQueue(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

describe('normal reprovision missing-rental dispatch failure notifications', () => {
  let deployments: FakeDeploymentRow[];
  let service: LifecycleService;
  let observer: ProvisionOutcomeNotificationObserver;
  let eventBus: HostPluginEventBus;
  let emitSpy: ReturnType<typeof vi.spyOn>;
  let lifecycleRepo: { fetchReprovisionableDevice: ReturnType<typeof vi.fn> };
  let provisionDispatcher: { dispatch: ReturnType<typeof vi.fn> };
  let provisionOperation: {
    assembleContext: ReturnType<typeof vi.fn>;
    assembleContextForReplay: ReturnType<typeof vi.fn>;
    assembleContextForResume: ReturnType<typeof vi.fn>;
    createReservation: ReturnType<typeof vi.fn>;
    createDeployment: ReturnType<typeof vi.fn>;
    acceptInvite: ReturnType<typeof vi.fn>;
    resolveProvisionInviteFlags: ReturnType<typeof vi.fn>;
    isKnownAccount: ReturnType<typeof vi.fn>;
    billedLineForDeployment: ReturnType<typeof vi.fn>;
    publish: ReturnType<typeof vi.fn>;
  };
  let notifications: {
    publish: ReturnType<typeof vi.fn>;
    clearHref: ReturnType<typeof vi.fn>;
  };

  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    deployments = [makeDeploymentRow()];
    const client = makeMockClient(deployments);
    ActiveRecordRegistry.configureForTest(client, null);
    vi.spyOn(DeploymentRecord, 'assertNicknameAvailable').mockResolvedValue(undefined);

    const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

    lifecycleRepo = {
      fetchReprovisionableDevice: vi.fn(async () => ({
        device: {
          id: 'device-1',
          storageDrives: [],
          server: {
            deployments: deployments
              .filter((d) => d.endDate === null)
              .map((d) => ({ id: d.id, customer: { id: d.customerId } })),
          },
        },
        sshKeys: [{ id: 'key-1', key: 'ssh-ed25519 AAAA' }],
        baseLayer: { id: 'layer-1', kind: LayerKind.BASE },
      })),
    };
    provisionDispatcher = { dispatch: vi.fn().mockResolvedValue(undefined) };
    provisionOperation = {
      assembleContext: vi.fn().mockResolvedValue({
        baseLayerId: 'layer-1',
        pubkeys: ['ssh-ed25519 AAAA'],
        supplierOrganizationId: 'supplier-org-1',
      }),
      assembleContextForReplay: vi.fn().mockResolvedValue({
        baseLayerId: 'layer-1',
        pubkeys: ['ssh-ed25519 AAAA'],
        supplierOrganizationId: 'supplier-org-1',
      }),
      assembleContextForResume: vi.fn().mockResolvedValue({ pubkeys: ['ssh-ed25519 AAAA'] }),
      createReservation: vi.fn().mockResolvedValue('res-1'),
      createDeployment: vi.fn().mockResolvedValue('dep-old'),
      acceptInvite: vi.fn().mockResolvedValue(undefined),
      resolveProvisionInviteFlags: vi.fn().mockResolvedValue({ fromInvite: false, manualBilling: false }),
      isKnownAccount: vi.fn().mockResolvedValue(false),
      billedLineForDeployment: vi.fn().mockResolvedValue({
        billingFrequency: BillingFrequency.WEEKLY,
        reservationPrice: 16_800,
        deviceName: 'host-1',
        deviceClass: 'H100',
        supplierOrganizationId: 'supplier-org-1',
      }),
      publish: vi.fn().mockResolvedValue(undefined),
    };
    notifications = {
      publish: vi.fn().mockResolvedValue(undefined),
      clearHref: vi.fn().mockResolvedValue(undefined),
    };

    const moduleRef = await Test.createTestingModule({
      providers: [
        LifecycleService,
        ReprovisionOperation,
        ProvisionOutcomeNotificationObserver,
        HostPluginEventBus,
        { provide: EventEmitter2, useValue: new EventEmitter2() },
        { provide: 'LoggerServiceHostPluginEventBus', useValue: logger },
        { provide: PLUGIN_EVENT_BUS, useExisting: HostPluginEventBus },
        {
          provide: HostPluginGateBus,
          useValue: { runGate: vi.fn().mockResolvedValue(undefined), markFailClosed: vi.fn() },
        },
        { provide: LifecycleRepository, useValue: lifecycleRepo },
        { provide: ProvisionDispatcher, useValue: provisionDispatcher },
        {
          provide: ProvisionValidatorService,
          useValue: {
            validateDiskGroupHomogeneity: vi.fn(),
            validateDiskGroupSizeLimits: vi.fn(),
          },
        },
        { provide: RebootOperation, useValue: { dispatch: vi.fn().mockResolvedValue(undefined) } },
        { provide: PowerControlOperation, useValue: { dispatch: vi.fn().mockResolvedValue(undefined) } },
        {
          provide: DeprovisionOperation,
          useValue: {
            assembleContext: vi.fn().mockResolvedValue({ deploymentId: 'dep-old' }),
            dispatch: vi.fn().mockResolvedValue(undefined),
            dispatchWithoutDeployment: vi.fn().mockResolvedValue(undefined),
            assertDispatchable: vi.fn().mockResolvedValue(undefined),
          },
        },
        { provide: ProvisionOperation, useValue: provisionOperation },
        { provide: ReservationsService, useValue: { endReservation: vi.fn().mockResolvedValue(undefined) } },
        {
          provide: ClusterNetworkService,
          useValue: {
            attach: vi.fn().mockResolvedValue({ pendingReason: null }),
            detach: vi.fn().mockResolvedValue(undefined),
          },
        },
        {
          provide: MaintenanceGateService,
          useValue: {
            assertDeviceNotUnderMaintenance: vi.fn().mockResolvedValue(undefined),
            activeWindowMessage: vi.fn().mockResolvedValue(null),
          },
        },
        { provide: ZctrlQueueService, useValue: { findLiveDeviceLockSaga: vi.fn().mockResolvedValue(null) } },
        {
          provide: DeviceContextService,
          useValue: {
            resolve: vi.fn().mockResolvedValue({ zoneId: 'zone-1' }),
            getDeviceZoneId: vi.fn().mockResolvedValue('zone-1'),
          },
        },
        { provide: DeviceLifecycleClaim, useValue: makeDeviceClaim() },
        { provide: DeviceTokensService, useValue: { runWithDeploymentTokenRevocation: vi.fn() } },
        { provide: NotificationPublisherService, useValue: notifications },
        { provide: DeviceRecordPublisher, useValue: { writeForDevice: vi.fn().mockResolvedValue({ written: true }) } },
        { provide: getQueueToken(LIFECYCLE_SCHEDULED_QUEUE), useValue: { add: vi.fn() } },
        { provide: getQueueToken(LIFECYCLE_WATCHDOG_QUEUE), useValue: { add: vi.fn() } },
        { provide: 'LoggerServiceLifecycleService', useValue: logger },
      ],
    }).compile();

    service = moduleRef.get(LifecycleService);
    eventBus = moduleRef.get(HostPluginEventBus);
    emitSpy = vi.spyOn(eventBus, 'emit');
    observer = moduleRef.get(ProvisionOutcomeNotificationObserver);
    observer.onModuleInit();
  });

  afterEach(() => {
    observer?.onModuleDestroy();
    ActiveRecordRegistry.configureForTest(null, null);
  });

  it('skips provision.failed and customer notification when the rental ended before reprovision dispatch', async () => {
    lifecycleRepo.fetchReprovisionableDevice.mockImplementationOnce(async () => {
      const result = {
        device: {
          id: 'device-1',
          storageDrives: [],
          server: { deployments: [{ id: 'dep-old', customer: { id: 'org-old' } }] },
        },
        sshKeys: [{ id: 'key-1', key: 'ssh-ed25519 AAAA' }],
        baseLayer: { id: 'layer-1', kind: LayerKind.BASE },
      };
      deployments[0].endDate = new Date();
      return result;
    });

    await expect(service.requestReprovision(makeReprovisionInput())).rejects.toThrow(
      new NotFoundException('Active deployment not found for reprovision'),
    );
    await flushObserverQueue();

    expect(emitSpy).toHaveBeenCalledWith(
      'lifecycle.failed',
      expect.objectContaining({
        jobType: JobType.Reprovision,
        deviceId: 'device-1',
        deploymentId: 'dep-old',
        error: 'Active deployment not found for reprovision',
      }),
    );
    expect(emitSpy).not.toHaveBeenCalledWith('provision.failed', expect.anything());
    expect(notifications.publish).not.toHaveBeenCalled();
    expect(provisionDispatcher.dispatch).not.toHaveBeenCalled();
  });

  it('skips provision.failed and customer notification when the server moved to another organization before dispatch', async () => {
    lifecycleRepo.fetchReprovisionableDevice.mockImplementationOnce(async () => {
      const result = {
        device: {
          id: 'device-1',
          storageDrives: [],
          server: { deployments: [{ id: 'dep-old', customer: { id: 'org-old' } }] },
        },
        sshKeys: [{ id: 'key-1', key: 'ssh-ed25519 AAAA' }],
        baseLayer: { id: 'layer-1', kind: LayerKind.BASE },
      };
      deployments[0].endDate = new Date();
      deployments.push(
        makeDeploymentRow({
          id: 'dep-new',
          nickname: 'new-box',
          deployerId: 'new-customer-user',
          customerId: 'org-new',
          deployer: { id: 'new-customer-user' },
        }),
      );
      return result;
    });

    await expect(service.requestReprovision(makeReprovisionInput())).rejects.toThrow(
      new NotFoundException('Active deployment not found for reprovision'),
    );
    await flushObserverQueue();

    expect(emitSpy).toHaveBeenCalledWith(
      'lifecycle.failed',
      expect.objectContaining({
        jobType: JobType.Reprovision,
        deviceId: 'device-1',
        deploymentId: 'dep-old',
      }),
    );
    expect(emitSpy).not.toHaveBeenCalledWith('provision.failed', expect.anything());
    expect(notifications.publish).not.toHaveBeenCalled();
    expect(provisionDispatcher.dispatch).not.toHaveBeenCalled();
  });

  it('skips provision.failed and customer notification when no active rental existed during assembleContext', async () => {
    deployments[0].endDate = new Date();

    await expect(service.requestReprovision(makeReprovisionInput())).rejects.toThrow(
      new NotFoundException('Active deployment not found for reprovision'),
    );
    await flushObserverQueue();

    expect(emitSpy).toHaveBeenCalledWith(
      'lifecycle.failed',
      expect.objectContaining({
        jobType: JobType.Reprovision,
        deviceId: 'device-1',
        deploymentId: null,
      }),
    );
    expect(emitSpy).not.toHaveBeenCalledWith('provision.failed', expect.anything());
    expect(notifications.publish).not.toHaveBeenCalled();
  });

  it('still emits provision.failed and notifies the current customer on a genuine reprovision dispatch error', async () => {
    provisionDispatcher.dispatch.mockRejectedValueOnce(new Error('zone controller enqueue failed'));

    await expect(service.requestReprovision(makeReprovisionInput())).rejects.toThrow('zone controller enqueue failed');
    await flushObserverQueue();

    expect(emitSpy).toHaveBeenCalledWith(
      'provision.failed',
      expect.objectContaining({
        jobType: JobType.Reprovision,
        deviceId: 'device-1',
        deploymentId: 'dep-old',
        organizationId: 'org-old',
        error: 'zone controller enqueue failed',
      }),
    );
    expect(notifications.publish).toHaveBeenCalledTimes(1);
    expect(notifications.publish).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'provision.failed',
        userIds: ['old-customer-user'],
        organizationId: 'org-old',
        title: 'Provisioning failed',
      }),
    );
  });

  it('still emits provision.failed and notifies the current customer on a NotFoundException from downstream dispatch', async () => {
    provisionDispatcher.dispatch.mockRejectedValueOnce(new NotFoundException('Zone zone-1 not found'));

    await expect(service.requestReprovision(makeReprovisionInput())).rejects.toThrow('Zone zone-1 not found');
    await flushObserverQueue();

    expect(emitSpy).toHaveBeenCalledWith(
      'provision.failed',
      expect.objectContaining({
        jobType: JobType.Reprovision,
        deploymentId: 'dep-old',
        error: 'Zone zone-1 not found',
      }),
    );
    expect(notifications.publish).toHaveBeenCalledTimes(1);
    expect(notifications.publish).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'provision.failed',
        userIds: ['old-customer-user'],
        organizationId: 'org-old',
      }),
    );
  });

  it('still emits provision.failed and notifies the customer on a genuine provision dispatch failure', async () => {
    provisionOperation.publish.mockRejectedValueOnce(new BadRequestException('invalid disk layout'));

    await expect(
      service.requestProvision({
        deviceId: 'device-1',
        userId: 'old-customer-user',
        organizationId: 'org-old',
        deploymentName: 'fresh-box',
        operatingSystemSlug: 'ubuntu-22',
        sshKeyIds: ['key-1'],
        diskLayouts: [],
        cloudInit: null,
        ipxeUrl: null,
        customizations: null,
        source: RequestSource.API,
      }),
    ).rejects.toThrow('invalid disk layout');
    await flushObserverQueue();

    expect(emitSpy).toHaveBeenCalledWith(
      'provision.failed',
      expect.objectContaining({
        jobType: JobType.Provision,
        deploymentId: 'dep-old',
        organizationId: 'org-old',
        error: 'invalid disk layout',
      }),
    );
    expect(notifications.publish).toHaveBeenCalledTimes(1);
    expect(notifications.publish).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'provision.failed',
        userIds: ['old-customer-user'],
        organizationId: 'org-old',
      }),
    );
  });
});
