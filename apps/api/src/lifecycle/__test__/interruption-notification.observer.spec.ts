// Proves interruption notices share one org audience and that a queued request keys off the incoming job.
import { PLUGIN_EVENT_BUS } from '@hydrahost/plugin-sdk';
import { Test } from '@nestjs/testing';
import { createMockDeploymentAggregate } from 'src/deployments/__test__/fixtures';
import { DeploymentRecord } from 'src/deployments/deployment.record';
import { NotificationPublisherService } from 'src/notifications/notification-publisher.service';
import { OrganizationMembershipsService } from 'src/organizations/members/organization-members.service';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { InterruptionNotificationObserver } from '../observers/interruption-notification.observer';

type Handler = (event: unknown) => void | Promise<void>;
type FindAggregate = typeof DeploymentRecord.findAggregateUnscoped;

describe('InterruptionNotificationObserver', () => {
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
  const memberships = { getMembersForAnOrganization: vi.fn() };

  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    handlers.clear();
    const moduleRef = await Test.createTestingModule({
      providers: [
        InterruptionNotificationObserver,
        { provide: PLUGIN_EVENT_BUS, useValue: eventBus },
        { provide: NotificationPublisherService, useValue: notifications },
        { provide: OrganizationMembershipsService, useValue: memberships },
      ],
    }).compile();
    moduleRef.get(InterruptionNotificationObserver).onModuleInit();
  });

  it('publishes a scheduled interruption notice to org members', async () => {
    memberships.getMembersForAnOrganization.mockResolvedValue([
      { user: { id: 'u-a', email: 'a@x.com' } },
      { user: { id: 'u-b', email: 'b@x.com' } },
    ]);
    vi.spyOn(DeploymentRecord, 'findAggregateUnscoped').mockResolvedValue({
      nickname: 'box',
    } as Awaited<ReturnType<FindAggregate>>);

    const interruptAt = new Date('2030-01-01T00:05:00.000Z');
    await handlers.get('deployment.interruption.scheduled')!({
      deploymentId: 'dep-1',
      organizationId: 'org-1',
      interruptAt,
    });

    expect(notifications.publish).toHaveBeenCalledTimes(1);
    expect(notifications.publish).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'deployment.interruption.scheduled',
        idempotencyKey: `interruption-scheduled:dep-1:${interruptAt.toISOString()}`,
        userIds: ['u-a', 'u-b'],
        organizationId: 'org-1',
        href: '/deployments/dep-1',
        alertSeverity: 'warning',
        threadKey: 'interruption:dep-1',
        channels: { inApp: true, email: true },
      }),
    );
    expect(String(notifications.publish.mock.calls[0]?.[0]?.body ?? '')).toContain('box');
  });

  it('skips the scheduled notice when the org id is null', async () => {
    await handlers.get('deployment.interruption.scheduled')!({
      deploymentId: 'dep-1',
      organizationId: null,
      interruptAt: new Date(),
    });
    expect(notifications.publish).not.toHaveBeenCalled();
  });

  it('publishes completion to the same org members as the warning', async () => {
    memberships.getMembersForAnOrganization.mockResolvedValue([
      { user: { id: 'deployer-1', email: 'dep@x.com' } },
      { user: { id: 'u-b', email: 'b@x.com' } },
    ]);
    vi.spyOn(DeploymentRecord, 'findAggregateUnscoped').mockResolvedValue({
      nickname: 'box',
      customerId: 'org-1',
      deployer: { id: 'deployer-1', email: 'dep@x.com' },
    } as Awaited<ReturnType<FindAggregate>>);

    await handlers.get('deployment.interruption.completed')!({ deploymentId: 'dep-1', organizationId: 'org-1' });

    expect(memberships.getMembersForAnOrganization).toHaveBeenCalledWith('org-1');
    expect(notifications.publish).toHaveBeenCalledWith({
      type: 'deployment.interruption.completed',
      idempotencyKey: 'interruption-completed:dep-1',
      userIds: ['deployer-1', 'u-b'],
      organizationId: 'org-1',
      title: 'Deployment interruption complete',
      body: 'Your deployment has been interrupted. Deployment: box.',
      threadKey: 'interruption:dep-1',
      channels: { inApp: true, email: true },
    });
  });

  it('publishes queued interruption to the incoming org members', async () => {
    memberships.getMembersForAnOrganization.mockResolvedValue([
      { user: { id: 'incoming-user', email: 'incoming@x.com' } },
    ]);

    await handlers.get('deployment.interruption.queued')!({
      incomingOrgId: 'incoming-org',
      deviceId: 'host-device',
      deploymentName: 'new-box',
      delayMs: 300_000,
      incomingJobId: 'job-incoming-1',
    });

    expect(memberships.getMembersForAnOrganization).toHaveBeenCalledWith('incoming-org');
    expect(notifications.publish).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'deployment.interruption.queued',
        idempotencyKey: 'interruption-queued:job-incoming-1',
        userIds: ['incoming-user'],
        organizationId: 'incoming-org',
        href: '/deployments',
        threadKey: 'interruption:incoming-org:host-device',
        channels: { inApp: true, email: true },
      }),
    );
    expect(String(notifications.publish.mock.calls[0]?.[0]?.body ?? '')).toContain('new-box');
    expect(String(notifications.publish.mock.calls[0]?.[0]?.body ?? '')).toContain('host-device');
    expect(notifications.publish.mock.calls[0]?.[0]).not.toHaveProperty('alertSeverity');
  });

  it('publishes completion to the deployment customer when the event has no organization', async () => {
    memberships.getMembersForAnOrganization.mockResolvedValue([{ user: { id: 'u-a', email: 'a@x.com' } }]);
    vi.spyOn(DeploymentRecord, 'findAggregateUnscoped').mockResolvedValue(
      createMockDeploymentAggregate({ nickname: 'box', customerId: 'customer-org' }),
    );

    await handlers.get('deployment.interruption.completed')!({ deploymentId: 'dep-1', organizationId: null });

    expect(memberships.getMembersForAnOrganization).toHaveBeenCalledWith('customer-org');
    expect(notifications.publish).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'deployment.interruption.completed',
        idempotencyKey: 'interruption-completed:dep-1',
        userIds: ['u-a'],
        organizationId: 'customer-org',
        threadKey: 'interruption:dep-1',
        channels: { inApp: true, email: true },
      }),
    );
    expect(notifications.publish).toHaveBeenCalledTimes(1);
    expect(notifications.publish.mock.calls[0]?.[0]).not.toHaveProperty('href');
    expect(String(notifications.publish.mock.calls[0]?.[0]?.body ?? '')).toContain('box');
  });

  it('skips completion when the event and the deployment have no organization', async () => {
    vi.spyOn(DeploymentRecord, 'findAggregateUnscoped').mockResolvedValue(
      createMockDeploymentAggregate({ customerId: '' }),
    );

    await handlers.get('deployment.interruption.completed')!({ deploymentId: 'dep-1', organizationId: null });

    expect(memberships.getMembersForAnOrganization).not.toHaveBeenCalled();
    expect(notifications.publish).not.toHaveBeenCalled();
  });

  it('does not subscribe to provision.started', () => {
    expect(handlers.has('provision.started')).toBe(false);
  });
});
