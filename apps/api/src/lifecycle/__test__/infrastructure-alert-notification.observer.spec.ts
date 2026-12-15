import { PLUGIN_EVENT_BUS } from '@hydrahost/plugin-sdk';
import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { NotificationPublisherService } from 'src/notifications/notification-publisher.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { InfrastructureAlertNotificationObserver } from '../observers/infrastructure-alert-notification.observer';

type Handler = (event: unknown) => void | Promise<void>;

describe('InfrastructureAlertNotificationObserver', () => {
  const handlers = new Map<string, Handler>();
  const eventBus = {
    emit: vi.fn(),
    off: vi.fn(),
    on: vi.fn((event: string, h: Handler) => {
      handlers.set(event, h);
      return () => {};
    }),
  };
  const notifications = {
    publish: vi.fn().mockResolvedValue(undefined),
  };
  const prisma = {
    user: { findUnique: vi.fn() },
    device: { findMany: vi.fn() },
    member: { findMany: vi.fn() },
  };

  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    handlers.clear();
    const moduleRef = await Test.createTestingModule({
      providers: [
        InfrastructureAlertNotificationObserver,
        { provide: PLUGIN_EVENT_BUS, useValue: eventBus },
        { provide: NotificationPublisherService, useValue: notifications },
        { provide: PrismaClient, useValue: prisma },
      ],
    }).compile();
    moduleRef.get(InfrastructureAlertNotificationObserver).onModuleInit();
  });

  it('publishes device.failed to the deployer resolved by email', async () => {
    prisma.user.findUnique.mockResolvedValue({ id: 'deployer-1' });

    await handlers.get('device.failed')!({
      deviceId: 'device-1',
      deviceName: 'host-1',
      primaryIp: '10.0.0.1',
      lifecycleJobId: 'job-1',
      occurredAt: new Date('2030-01-02T00:00:00.000Z'),
      deployment: {
        id: 'dep-1',
        customerOrganizationId: 'org-1',
        operatingSystemName: 'Ubuntu',
        deployer: { email: 'dep@x.com', firstName: 'A', lastName: 'B' },
      },
    });

    expect(prisma.user.findUnique).toHaveBeenCalledWith({
      where: { email: 'dep@x.com' },
      select: { id: true },
    });
    expect(notifications.publish).toHaveBeenCalledWith({
      type: 'device.failed',
      idempotencyKey: 'device-failed:device-1:dep-1:job-1',
      userIds: ['deployer-1'],
      organizationId: 'org-1',
      title: 'Device failed',
      body: 'Device host-1 reported a failure while deployed.',
      href: '/deployments/dep-1',
      details: [
        { label: 'Device', value: 'host-1' },
        { label: 'Primary IP', value: '10.0.0.1' },
        { label: 'Deployment', value: 'dep-1' },
        { label: 'OS', value: 'Ubuntu' },
      ],
      alertSeverity: 'error',
      threadKey: 'device:device-1',
      channels: { inApp: true, email: true },
    });
  });

  it('skips device.failed when there is no active deployment', async () => {
    await handlers.get('device.failed')!({
      deviceId: 'device-1',
      deviceName: 'host-1',
      primaryIp: null,
      deployment: null,
    });

    expect(prisma.user.findUnique).not.toHaveBeenCalled();
    expect(notifications.publish).not.toHaveBeenCalled();
  });

  it('skips device.failed when the deployer email does not resolve to a user', async () => {
    prisma.user.findUnique.mockResolvedValue(null);

    await handlers.get('device.failed')!({
      deviceId: 'device-1',
      deviceName: 'host-1',
      primaryIp: null,
      deployment: {
        id: 'dep-1',
        customerOrganizationId: 'org-1',
        operatingSystemName: null,
        deployer: { email: 'missing@x.com', firstName: 'A', lastName: 'B' },
      },
    });

    expect(notifications.publish).not.toHaveBeenCalled();
  });

  it('publishes zone.alert to members of every supplier org with a device in the zone', async () => {
    prisma.device.findMany.mockResolvedValue([{ supplierId: 'sup-a' }, { supplierId: 'sup-b' }]);
    prisma.member.findMany.mockResolvedValue([
      { organizationId: 'sup-a', user: { id: 'u-a' } },
      { organizationId: 'sup-b', user: { id: 'u-b' } },
    ]);
    const lastHeartbeatAt = new Date('2030-01-01T00:00:00.000Z');

    await handlers.get('zone.alert')!({
      zoneId: 'zone-1',
      zoneName: 'iad-1',
      lastHeartbeatAt,
      timeSinceHeartbeatSeconds: 120,
      deviceCount: 10,
      activeRentalsCount: 3,
    });

    expect(prisma.device.findMany).toHaveBeenCalledWith({
      where: { zoneId: 'zone-1', deletedAt: null, supplierId: { not: null } },
      select: { supplierId: true },
      distinct: ['supplierId'],
    });
    expect(prisma.member.findMany).toHaveBeenCalledWith({
      where: { organizationId: { in: ['sup-a', 'sup-b'] }, deletedAt: null, user: { kind: 'Human' } },
      select: { organizationId: true, user: { select: { id: true } } },
    });
    expect(notifications.publish).toHaveBeenNthCalledWith(1, {
      type: 'zone.alert',
      idempotencyKey: `zone-alert:zone-1:${lastHeartbeatAt.toISOString()}:sup-a`,
      userIds: ['u-a'],
      organizationId: 'sup-a',
      title: 'Zone offline',
      body: `Zone iad-1 is offline. Last heartbeat ${lastHeartbeatAt.toISOString()} (120s ago). 10 devices, 3 active rentals.`,
      href: '/dcim/zones/zone-1',
      details: [
        { label: 'Zone', value: 'iad-1' },
        { label: 'Last heartbeat', value: `${lastHeartbeatAt.toISOString()} (120s ago)` },
        { label: 'Devices', value: '10' },
        { label: 'Active rentals', value: '3' },
      ],
      alertSeverity: 'error',
      threadKey: 'zone:zone-1:sup-a',
      channels: { inApp: true, email: true },
    });
    expect(notifications.publish).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        idempotencyKey: `zone-alert:zone-1:${lastHeartbeatAt.toISOString()}:sup-b`,
        userIds: ['u-b'],
        organizationId: 'sup-b',
        threadKey: 'zone:zone-1:sup-b',
      }),
    );
  });

  it('does not notify members of orgs that have no device in the zone', async () => {
    prisma.device.findMany.mockResolvedValue([{ supplierId: 'sup-a' }]);
    prisma.member.findMany.mockResolvedValue([{ organizationId: 'sup-a', user: { id: 'u-a' } }]);

    await handlers.get('zone.alert')!({
      zoneId: 'zone-1',
      zoneName: 'iad-1',
      lastHeartbeatAt: new Date('2030-01-01T00:00:00.000Z'),
      timeSinceHeartbeatSeconds: 120,
      deviceCount: 1,
      activeRentalsCount: 0,
    });

    expect(prisma.member.findMany).toHaveBeenCalledWith({
      where: { organizationId: { in: ['sup-a'] }, deletedAt: null, user: { kind: 'Human' } },
      select: { organizationId: true, user: { select: { id: true } } },
    });
    expect(notifications.publish).toHaveBeenCalledWith(
      expect.objectContaining({ userIds: ['u-a'], organizationId: 'sup-a' }),
    );
  });

  it('does not add recipients from isInstanceOperator alone', async () => {
    prisma.device.findMany.mockResolvedValue([]);

    await handlers.get('zone.alert')!({
      zoneId: 'zone-1',
      zoneName: 'iad-1',
      lastHeartbeatAt: new Date(),
      timeSinceHeartbeatSeconds: 1,
      deviceCount: 0,
      activeRentalsCount: 0,
    });

    expect(prisma.member.findMany).not.toHaveBeenCalled();
    expect(notifications.publish).not.toHaveBeenCalled();
  });

  it('publishes bridge.alert to the same zone supplier recipients', async () => {
    prisma.device.findMany.mockResolvedValue([{ supplierId: 'sup-a' }]);
    prisma.member.findMany.mockResolvedValue([{ organizationId: 'sup-a', user: { id: 'u-a' } }]);
    const lastSeenAt = new Date('2030-01-01T01:00:00.000Z');

    await handlers.get('bridge.alert')!({
      deviceId: 'zctrl-device',
      instanceId: 'zctrl-1',
      zoneId: 'zone-1',
      zoneName: 'iad-1',
      lastSeenAt,
      offlineSince: lastSeenAt,
      timeSinceLastSeenSeconds: 90,
      bridgeVersion: '1.0.0',
    });

    expect(prisma.device.findMany).toHaveBeenCalledWith({
      where: { zoneId: 'zone-1', deletedAt: null, supplierId: { not: null } },
      select: { supplierId: true },
      distinct: ['supplierId'],
    });
    expect(notifications.publish).toHaveBeenCalledWith({
      type: 'bridge.alert',
      idempotencyKey: `bridge-alert:zctrl-device:${lastSeenAt.toISOString()}:sup-a`,
      userIds: ['u-a'],
      organizationId: 'sup-a',
      title: 'Zone controller offline',
      body: `Zone controller zctrl-1 in zone iad-1 is offline. Last seen ${lastSeenAt.toISOString()} (90s ago).`,
      href: '/dcim/zones/zone-1',
      details: [
        { label: 'Zone controller', value: 'zctrl-1' },
        { label: 'Zone', value: 'iad-1' },
        { label: 'Last seen', value: `${lastSeenAt.toISOString()} (90s ago)` },
        { label: 'Version', value: '1.0.0' },
      ],
      alertSeverity: 'error',
      threadKey: 'bridge:zctrl-device:sup-a',
      channels: { inApp: true, email: true },
    });
  });

  it('skips bridge.alert when zoneId is missing', async () => {
    await handlers.get('bridge.alert')!({
      deviceId: 'zctrl-device',
      instanceId: 'zctrl-1',
      zoneId: '',
      zoneName: 'iad-1',
      lastSeenAt: new Date(),
      offlineSince: new Date(),
      timeSinceLastSeenSeconds: 90,
      bridgeVersion: null,
    });

    expect(prisma.device.findMany).not.toHaveBeenCalled();
    expect(notifications.publish).not.toHaveBeenCalled();
  });

  it('publishes deployment.fabric_failed to the zone supplier recipients', async () => {
    prisma.device.findMany.mockResolvedValue([{ supplierId: 'sup-a' }]);
    prisma.member.findMany.mockResolvedValue([{ organizationId: 'sup-a', user: { id: 'u-a' } }]);

    await handlers.get('deployment.fabric_failed')!({
      deploymentId: 'dep-1',
      deviceId: 'gpu-0001',
      zoneId: 'zone-1',
      organizationId: 'org-1',
      operation: 'release',
      pkey: '0x100',
      planId: 'plan-9',
      errorCode: 'remove_unsupported',
      message: 'this UFM cannot remove host gpu-0001 from partition 0x100',
    });

    expect(notifications.publish).toHaveBeenCalledWith({
      type: 'deployment.fabric_failed',
      idempotencyKey: 'fabric-failed:dep-1:plan-9:sup-a',
      userIds: ['u-a'],
      organizationId: 'sup-a',
      title: 'InfiniBand partition update failed',
      body: 'Host gpu-0001 could not leave InfiniBand partition 0x100 for deployment dep-1 (remove_unsupported): this UFM cannot remove host gpu-0001 from partition 0x100',
      href: '/dcim/zones/zone-1',
      details: [
        { label: 'Host', value: 'gpu-0001' },
        { label: 'Partition', value: '0x100' },
        { label: 'Deployment', value: 'dep-1' },
        { label: 'Error code', value: 'remove_unsupported' },
      ],
      alertSeverity: 'error',
      threadKey: 'fabric:dep-1:sup-a',
      channels: { inApp: true, email: true },
    });
  });

  it('skips deployment.fabric_failed when there are no supplier recipients', async () => {
    prisma.device.findMany.mockResolvedValue([]);
    prisma.member.findMany.mockResolvedValue([]);

    await handlers.get('deployment.fabric_failed')!({
      deploymentId: 'dep-1',
      deviceId: null,
      zoneId: 'zone-1',
      organizationId: null,
      operation: 'apply',
      pkey: null,
      planId: 'plan-9',
      errorCode: 'ufm_unreachable',
      message: 'no answer',
    });

    expect(notifications.publish).not.toHaveBeenCalled();
  });

  it('skips zone.alert when there are no supplier recipients', async () => {
    prisma.device.findMany.mockResolvedValue([{ supplierId: 'sup-a' }]);
    prisma.member.findMany.mockResolvedValue([]);

    await handlers.get('zone.alert')!({
      zoneId: 'zone-1',
      zoneName: 'iad-1',
      lastHeartbeatAt: new Date(),
      timeSinceHeartbeatSeconds: 1,
      deviceCount: 0,
      activeRentalsCount: 0,
    });

    expect(notifications.publish).not.toHaveBeenCalled();
  });

  it('publishes later supplier orgs when an earlier publish fails', async () => {
    const warnings: string[] = [];
    vi.spyOn(Logger.prototype, 'warn').mockImplementation((message: unknown) => {
      warnings.push(String(message));
    });
    prisma.device.findMany.mockResolvedValue([{ supplierId: 'sup-a' }, { supplierId: 'sup-b' }]);
    prisma.member.findMany.mockResolvedValue([
      { organizationId: 'sup-a', user: { id: 'u-1' } },
      { organizationId: 'sup-b', user: { id: 'u-1' } },
    ]);
    notifications.publish.mockReset();
    notifications.publish.mockRejectedValueOnce(new Error('db down')).mockResolvedValueOnce(undefined);

    await handlers.get('zone.alert')!({
      zoneId: 'zone-1',
      zoneName: 'iad-1',
      lastHeartbeatAt: new Date('2030-01-01T00:00:00.000Z'),
      timeSinceHeartbeatSeconds: 120,
      deviceCount: 10,
      activeRentalsCount: 3,
    });

    expect(notifications.publish).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ organizationId: 'sup-a', threadKey: 'zone:zone-1:sup-a', userIds: ['u-1'] }),
    );
    expect(notifications.publish).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ organizationId: 'sup-b', threadKey: 'zone:zone-1:sup-b', userIds: ['u-1'] }),
    );
    expect(warnings.some((line) => line.includes('supplier org sup-a'))).toBe(true);
    expect(warnings.some((line) => line.includes('Failed to publish zone.alert notification'))).toBe(false);
  });

  it('still reports a zone.alert when every supplier publish fails', async () => {
    const warnings: string[] = [];
    vi.spyOn(Logger.prototype, 'warn').mockImplementation((message: unknown) => {
      warnings.push(String(message));
    });
    prisma.device.findMany.mockResolvedValue([{ supplierId: 'sup-a' }, { supplierId: 'sup-b' }]);
    prisma.member.findMany.mockResolvedValue([
      { organizationId: 'sup-a', user: { id: 'u-a' } },
      { organizationId: 'sup-b', user: { id: 'u-b' } },
    ]);
    notifications.publish.mockReset();
    notifications.publish.mockRejectedValue(new Error('db down'));

    await expect(
      handlers.get('zone.alert')!({
        zoneId: 'zone-1',
        zoneName: 'iad-1',
        lastHeartbeatAt: new Date('2030-01-01T00:00:00.000Z'),
        timeSinceHeartbeatSeconds: 120,
        deviceCount: 10,
        activeRentalsCount: 3,
      }),
    ).resolves.toBeUndefined();

    expect(notifications.publish).toHaveBeenCalledTimes(2);
    expect(warnings.some((line) => line.includes('Failed to publish zone.alert notification'))).toBe(true);
  });

  it('reuses the same zone.alert idempotency key for the same timestamp', async () => {
    prisma.device.findMany.mockResolvedValue([{ supplierId: 'sup-a' }]);
    prisma.member.findMany.mockResolvedValue([{ organizationId: 'sup-a', user: { id: 'u-a' } }]);
    const lastHeartbeatAt = new Date('2030-01-01T00:00:00.000Z');
    const event = {
      zoneId: 'zone-1',
      zoneName: 'iad-1',
      lastHeartbeatAt,
      timeSinceHeartbeatSeconds: 120,
      deviceCount: 10,
      activeRentalsCount: 3,
    };

    await handlers.get('zone.alert')!(event);
    await handlers.get('zone.alert')!(event);

    expect(notifications.publish).toHaveBeenCalledTimes(2);
    expect(notifications.publish.mock.calls[0][0].idempotencyKey).toBe(
      `zone-alert:zone-1:${lastHeartbeatAt.toISOString()}:sup-a`,
    );
    expect(notifications.publish.mock.calls[1][0].idempotencyKey).toBe(
      notifications.publish.mock.calls[0][0].idempotencyKey,
    );
  });
});
