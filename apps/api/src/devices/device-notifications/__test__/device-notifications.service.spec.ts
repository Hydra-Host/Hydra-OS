import { PLUGIN_EVENT_BUS } from '@hydrahost/plugin-sdk';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { DeviceRole, JobType } from '@repo/database';
import { NotificationPublisherService } from 'src/notifications/notification-publisher.service';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { StatusTransitionType } from '../../device-status-effects/transitions';
import { type FailureJob, DeviceNotificationsRepository } from '../device-notifications.repository';
import { DeviceNotificationsService } from '../device-notifications.service';

async function buildService(overrides?: {
  hhEnv?: string;
  deviceRow?: unknown;
  failureJob?: FailureJob | null;
}): Promise<{
  service: DeviceNotificationsService;
  emit: ReturnType<typeof vi.fn>;
  getFailureJob: ReturnType<typeof vi.fn>;
  loggerLog: ReturnType<typeof vi.fn>;
  getDeviceWithSupplierAndDeployment: ReturnType<typeof vi.fn>;
  publish: ReturnType<typeof vi.fn>;
}> {
  const deviceRow =
    overrides?.deviceRow === undefined
      ? {
          deviceId: 'device-1',
          primaryIp4: '10.0.0.5',
          primaryIp6: null,
          device: { name: 'host-1', lastJobId: 'job-1', role: DeviceRole.Server, deployments: [] },
        }
      : overrides.deviceRow;

  const getFailureJob = vi.fn().mockResolvedValue(overrides?.failureJob ?? null);
  const getDeviceWithSupplierAndDeployment = vi.fn().mockResolvedValue(deviceRow);
  const repo = { getDeviceWithSupplierAndDeployment, getFailureJob };
  const publish = vi.fn().mockResolvedValue(undefined);

  const emit = vi.fn();
  const eventBus = { emit, on: vi.fn().mockReturnValue(() => {}), off: vi.fn() };

  const loggerMocks = { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), verbose: vi.fn() };

  const module: TestingModule = await Test.createTestingModule({
    providers: [
      DeviceNotificationsService,
      { provide: NotificationPublisherService, useValue: { publish } },
      { provide: DeviceNotificationsRepository, useValue: repo },
      {
        provide: ConfigService,
        useValue: { get: vi.fn((key: string) => (key === 'HH_ENV' ? (overrides?.hhEnv ?? 'prod') : undefined)) },
      },
      { provide: PLUGIN_EVENT_BUS, useValue: eventBus },
      {
        provide: 'LoggerServiceDeviceNotificationsService',
        useValue: loggerMocks,
      },
    ],
  }).compile();

  const service = module.get(DeviceNotificationsService);
  return {
    service,
    emit,
    getFailureJob,
    loggerLog: loggerMocks.log,
    getDeviceWithSupplierAndDeployment,
    publish,
  };
}

const OCCURRED_AT = new Date('2026-10-06T12:00:00.000Z');
const CAUSED_BY_JOB_1 = { cause: { jobId: 'job-1' }, occurredAt: OCCURRED_AT };

describe('DeviceNotificationsService.handleDeviceFailure', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    [JobType.Provision, 'provision_failed'],
    [JobType.Reprovision, 'provision_failed'],
    [JobType.Deprovision, 'deprovision_failed'],
    [JobType.Commission, 'commission_failed'],
    [JobType.Reboot, 'status_failed'],
    [JobType.PowerOff, 'status_failed'],
    [JobType.Enrichment, 'status_failed'],
  ])('maps lifecycle job type %s to failure class %s', async (jobType, expected) => {
    const { service, emit } = await buildService({
      failureJob: { isLifecycle: true, jobType, error: 'boom' },
    });

    await service.handleDeviceFailure('device-1', CAUSED_BY_JOB_1);

    expect(emit).toHaveBeenCalledWith(
      'device.failed',
      expect.objectContaining({ failureClass: expected, lifecycleJobId: 'job-1', errorSummary: 'boom' }),
    );
  });

  it('sets lifecycleJobId null for a legacy job', async () => {
    const { service, emit } = await buildService({
      failureJob: { isLifecycle: false, jobType: JobType.Provision, error: null },
    });

    await service.handleDeviceFailure('device-1', CAUSED_BY_JOB_1);

    expect(emit).toHaveBeenCalledWith(
      'device.failed',
      expect.objectContaining({ failureClass: 'provision_failed', lifecycleJobId: null, errorSummary: null }),
    );
  });

  it('emits status_failed without guessing from device.lastJobId when the transition names no cause', async () => {
    const { service, emit, getFailureJob } = await buildService({
      failureJob: { isLifecycle: true, jobType: JobType.Provision, error: 'stale' },
    });

    await service.handleDeviceFailure('device-1', { cause: null, occurredAt: OCCURRED_AT });

    expect(getFailureJob).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledWith(
      'device.failed',
      expect.objectContaining({ failureClass: 'status_failed', lifecycleJobId: null, errorSummary: null }),
    );
  });

  it('attributes the failure to the cause stamped at write time, not the current device.lastJobId', async () => {
    const { service, emit, getFailureJob } = await buildService({
      deviceRow: {
        deviceId: 'device-1',
        primaryIp4: null,
        primaryIp6: null,
        device: { name: 'host-1', lastJobId: 'power-op-9', role: DeviceRole.Server, deployments: [] },
      },
      failureJob: { isLifecycle: true, jobType: JobType.Deprovision, error: 'wipe failed' },
    });

    await service.handleDeviceFailure('device-1', { cause: { jobId: 'lc-b' }, occurredAt: OCCURRED_AT });

    expect(getFailureJob).toHaveBeenCalledWith('lc-b');
    expect(emit).toHaveBeenCalledWith(
      'device.failed',
      expect.objectContaining({ failureClass: 'deprovision_failed', lifecycleJobId: 'lc-b', occurredAt: OCCURRED_AT }),
    );
  });

  it('emits status_failed with no lifecycleJobId when the stamped cause resolves to no job', async () => {
    const { service, emit, getFailureJob } = await buildService({ failureJob: null });

    await service.handleDeviceFailure('device-1', CAUSED_BY_JOB_1);

    expect(getFailureJob).toHaveBeenCalledWith('job-1');
    expect(emit).toHaveBeenCalledWith(
      'device.failed',
      expect.objectContaining({ failureClass: 'status_failed', lifecycleJobId: null, errorSummary: null }),
    );
  });

  it('still emits as status_failed when the failure job lookup throws', async () => {
    const { service, emit, getFailureJob } = await buildService();
    getFailureJob.mockRejectedValue(new Error('connection pool exhausted'));

    await service.handleDeviceFailure('device-1', CAUSED_BY_JOB_1);

    expect(getFailureJob).toHaveBeenCalledWith('job-1');
    expect(emit).toHaveBeenCalledWith(
      'device.failed',
      expect.objectContaining({ failureClass: 'status_failed', lifecycleJobId: null, errorSummary: null }),
    );
  });

  it('truncates errorSummary to 300 characters', async () => {
    const { service, emit } = await buildService({
      failureJob: { isLifecycle: true, jobType: JobType.Provision, error: 'x'.repeat(500) },
    });

    await service.handleDeviceFailure('device-1', CAUSED_BY_JOB_1);

    const payload = emit.mock.calls[0][1];
    expect(payload.errorSummary).toHaveLength(300);
  });

  it('passes the queued transition context through from the status-effects entry point', async () => {
    const { service, emit, getFailureJob } = await buildService({
      failureJob: { isLifecycle: true, jobType: JobType.Provision, error: null },
    });

    await service.handleStatusTransitionNotification(StatusTransitionType.FailedStatus, 'device-1', CAUSED_BY_JOB_1);

    expect(getFailureJob).toHaveBeenCalledWith('job-1');
    expect(emit).toHaveBeenCalledWith(
      'device.failed',
      expect.objectContaining({ failureClass: 'provision_failed', lifecycleJobId: 'job-1', occurredAt: OCCURRED_AT }),
    );
  });

  it('does not emit outside prod', async () => {
    const { service, emit } = await buildService({ hhEnv: 'local' });

    await service.handleStatusTransitionNotification(StatusTransitionType.FailedStatus, 'device-1');

    expect(emit).not.toHaveBeenCalled();
  });

  it('emits device.failed for a Server-role device', async () => {
    const { service, emit } = await buildService({
      failureJob: { isLifecycle: true, jobType: JobType.Provision, error: 'boom' },
    });

    await service.handleDeviceFailure('device-1', CAUSED_BY_JOB_1);

    expect(emit).toHaveBeenCalledWith('device.failed', expect.objectContaining({ failureClass: 'provision_failed' }));
  });

  it('does not emit and logs the skip message for a null-role (commissioning) device', async () => {
    const { service, emit, loggerLog } = await buildService({
      deviceRow: {
        deviceId: 'device-1',
        primaryIp4: null,
        primaryIp6: null,
        device: { name: 'host-1', lastJobId: 'job-1', role: null, deployments: [] },
      },
    });

    await service.handleDeviceFailure('device-1', CAUSED_BY_JOB_1);

    expect(emit).not.toHaveBeenCalled();
    expect(loggerLog).toHaveBeenCalledWith('Skipping device.failed for device-1 — role is null, not Server');
  });

  it('does not emit and logs the skip message for a Bridge-role device', async () => {
    const { service, emit, loggerLog } = await buildService({
      deviceRow: {
        deviceId: 'device-1',
        primaryIp4: null,
        primaryIp6: null,
        device: { name: 'host-1', lastJobId: 'job-1', role: DeviceRole.Bridge, deployments: [] },
      },
    });

    await service.handleDeviceFailure('device-1', CAUSED_BY_JOB_1);

    expect(emit).not.toHaveBeenCalled();
    expect(loggerLog).toHaveBeenCalledWith('Skipping device.failed for device-1 — role is Bridge, not Server');
  });
});

describe('DeviceNotificationsService.handleStatusTransitionNotification on a lifecycle revert', () => {
  const supplier = {
    id: 'supplier-1',
    name: 'Supplier',
    members: [{ user: { id: 'user-ops', email: 'ops@supplier.test' } }],
  };
  const supplierRow = (deployments: unknown[]) => ({
    deviceId: 'device-1',
    primaryIp4: '10.0.0.5',
    primaryIp6: null,
    device: { name: 'host-1', lastJobId: 'job-1', supplier, deployments },
  });
  type Built = Awaited<ReturnType<typeof buildService>>;
  const cases = [
    {
      transition: StatusTransitionType.InventorySuccess,
      deviceRow: supplierRow([]),
      expectNotified: (built: Built) =>
        expect(built.publish).toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'supplier.device.inventory',
            userIds: ['user-ops'],
            href: '/dcim/servers/device-1/settings',
            details: [
              { label: 'Device', value: 'host-1' },
              { label: 'Primary IP', value: '10.0.0.5' },
              { label: 'Supplier', value: 'Supplier' },
            ],
            threadKey: 'supplier-device:device-1',
            channels: { inApp: true, email: true },
          }),
        ),
    },
    {
      transition: StatusTransitionType.ProvisionSuccess,
      deviceRow: supplierRow([{ id: 'dep-1', customerId: 'customer-1', lifecycleActions: [] }]),
      expectNotified: (built: Built) =>
        expect(built.publish).toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'supplier.device.provisioned',
            userIds: ['user-ops'],
            href: '/dcim/servers',
            details: [
              { label: 'Device', value: 'host-1' },
              { label: 'Primary IP', value: '10.0.0.5' },
              { label: 'Supplier', value: 'Supplier' },
              { label: 'Reservation', value: 'Customer Rental' },
            ],
            threadKey: 'supplier-device:device-1',
            channels: { inApp: true, email: true },
          }),
        ),
    },
    {
      transition: StatusTransitionType.FailedStatus,
      deviceRow: undefined,
      expectNotified: (built: Built) => expect(built.emit).toHaveBeenCalledWith('device.failed', expect.any(Object)),
    },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(cases)('sends no notification for a reverted $transition', async ({ transition, deviceRow }) => {
    const built = await buildService({ deviceRow });

    await built.service.handleStatusTransitionNotification(transition, 'device-1', {
      cause: { jobId: 'job-1', revert: true },
      occurredAt: OCCURRED_AT,
    });

    expect(built.getDeviceWithSupplierAndDeployment).not.toHaveBeenCalled();
    expect(built.publish).not.toHaveBeenCalled();
    expect(built.emit).not.toHaveBeenCalled();
  });

  it.each(cases)('still notifies for an unmarked $transition', async ({ transition, deviceRow, expectNotified }) => {
    const built = await buildService({ deviceRow });

    await built.service.handleStatusTransitionNotification(transition, 'device-1', CAUSED_BY_JOB_1);

    expectNotified(built);
  });
});

describe('DeviceNotificationsService.sendDeviceInInventoryNotification idempotency', () => {
  const supplier = {
    id: 'supplier-1',
    name: 'Supplier',
    members: [{ user: { id: 'user-ops', email: 'ops@supplier.test' } }],
  };
  const deviceRow = {
    deviceId: 'device-1',
    primaryIp4: '10.0.0.5',
    primaryIp6: null,
    device: { name: 'host-1', lastJobId: 'job-1', supplier, deployments: [] },
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keys each entry into inventory separately so a device that cycles back is notified again', async () => {
    const built = await buildService({ deviceRow });
    const secondEntry = new Date('2026-10-20T08:30:00.000Z');

    await built.service.handleStatusTransitionNotification(StatusTransitionType.InventorySuccess, 'device-1', {
      cause: null,
      occurredAt: OCCURRED_AT,
    });
    await built.service.handleStatusTransitionNotification(StatusTransitionType.InventorySuccess, 'device-1', {
      cause: null,
      occurredAt: secondEntry,
    });

    expect(built.publish).toHaveBeenCalledTimes(2);
    expect(built.publish.mock.calls.map(([input]) => input.idempotencyKey)).toEqual([
      `supplier-inventory:device-1:${OCCURRED_AT.toISOString()}`,
      `supplier-inventory:device-1:${secondEntry.toISOString()}`,
    ]);
  });

  it('reuses the key when the same transition is retried', async () => {
    const built = await buildService({ deviceRow });
    const context = { cause: null, occurredAt: OCCURRED_AT };

    await built.service.handleStatusTransitionNotification(StatusTransitionType.InventorySuccess, 'device-1', context);
    await built.service.handleStatusTransitionNotification(StatusTransitionType.InventorySuccess, 'device-1', context);

    const [first, second] = built.publish.mock.calls.map(([input]) => input.idempotencyKey);
    expect(second).toBe(first);
  });

  it('prefers the cause job id over occurredAt', async () => {
    const built = await buildService({ deviceRow });

    await built.service.handleStatusTransitionNotification(
      StatusTransitionType.InventorySuccess,
      'device-1',
      CAUSED_BY_JOB_1,
    );

    expect(built.publish).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: 'supplier-inventory:device-1:job-1' }),
    );
  });
});
