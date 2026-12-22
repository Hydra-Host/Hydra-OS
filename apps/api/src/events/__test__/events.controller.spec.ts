// Unit coverage for resolveDeviceEventViewer and EventsController SSE stream filtering.
import { DeviceEventFrameSchema, NOTIFICATION_SSE_EVENT_TYPE, type NotificationPingAlert } from '@repo/api-client';
import { Subject } from 'rxjs';
import { AuthType } from 'src/auth/identity-context';
import { ContextService } from 'src/common/context/context.service';
import { LoggerService } from 'src/logger/logger.service';
import { describe, expect, it, vi } from 'vitest';
import { resolveDeviceEventViewer, type DeviceEventViewerContext } from '../device-event-viewer';
import { EventsController } from '../events.controller';
import {
  DEVICE_HEALTH_RECORDED,
  DEVICE_METADATA_UPDATED,
  JOB_EVENT_RECORDED,
  type DeviceEvent,
} from '../events.types';
import { RedisPubSubService, type NotificationPing } from '../redis-pubsub.service';

function makeEvent(organizationId: string | null, deviceId: string, supplierId: string | null = null): DeviceEvent {
  return {
    type: DEVICE_METADATA_UPDATED,
    deviceId,
    deploymentId: null,
    organizationId,
    supplierId,
    status: 'inventory',
    powerStatus: null,
  };
}

function makeHealthEvent(
  organizationId: string | null,
  deviceId: string,
  supplierId: string | null = null,
): DeviceEvent {
  return {
    type: DEVICE_HEALTH_RECORDED,
    deviceId,
    organizationId,
    supplierId,
    healthCheckId: 'hc-1',
    testedAt: '2026-12-21T00:00:00.000Z',
  };
}

function makeJobEvent(organizationId: string | null, deviceId: string, supplierId: string | null = null): DeviceEvent {
  return {
    type: JOB_EVENT_RECORDED,
    deviceId,
    deploymentId: 'dep-1',
    organizationId,
    supplierId,
    jobId: 'job-1',
    phase: 'RUNNING',
  };
}

interface ViewerOptions {
  isInstanceOperator?: boolean;
  isOperatorAudience?: boolean;
  permissions?: readonly string[];
}

function makeViewerContext(organizationId: string | null, viewer: ViewerOptions = {}): DeviceEventViewerContext {
  const permissionSet = new Set(viewer.permissions ?? []);
  return {
    identity: organizationId ? { organizationId } : undefined,
    isInstanceOperator: viewer.isInstanceOperator ?? false,
    isOperatorAudience: viewer.isOperatorAudience ?? false,
    hasPermission: (resource: string, action: string) => permissionSet.has(`${resource}:${action}`),
  };
}

function setup(organizationId: string | null, viewer: ViewerOptions = {}) {
  const deviceEvents$ = new Subject<DeviceEvent>();
  const redisPubSub = { deviceEvents$ } as unknown as RedisPubSubService;
  const contextService = {
    ...makeViewerContext(organizationId, viewer),
    userId: 'user-1',
  } as unknown as ContextService;
  const logger = { log: () => {} } as unknown as LoggerService;
  const controller = new EventsController(redisPubSub, contextService, logger);

  const received: string[] = [];
  const types: string[] = [];
  controller.streamDeviceEvents().subscribe((msg) => {
    const frame = DeviceEventFrameSchema.parse(JSON.parse(msg.data));
    received.push(frame.deviceId);
    types.push(frame.type);
  });
  return { deviceEvents$, received, types };
}

describe('resolveDeviceEventViewer', () => {
  it('returns an unscoped viewer with no job read when identity is undefined', () => {
    const hasPermission = vi.fn(() => true);
    const viewer = resolveDeviceEventViewer({
      identity: undefined,
      isInstanceOperator: true,
      isOperatorAudience: true,
      hasPermission,
    });

    expect(viewer).toEqual({ organizationId: null, canReadJobs: false });
    expect(hasPermission).not.toHaveBeenCalled();
  });

  it('unscopes device events for an operator-audience caller holding admin.servers:read', () => {
    const viewer = resolveDeviceEventViewer(
      makeViewerContext('org-staff', { isOperatorAudience: true, permissions: ['admin.servers:read'] }),
    );

    expect(viewer).toEqual({ organizationId: null, canReadJobs: false });
  });

  it('keeps org scoping for an operator-audience caller lacking admin.servers:read', () => {
    const viewer = resolveDeviceEventViewer(
      makeViewerContext('org-staff', { isOperatorAudience: true, permissions: ['admin.organizations:read'] }),
    );

    expect(viewer).toEqual({ organizationId: 'org-staff', canReadJobs: false });
  });

  it('keeps org scoping when admin.servers:read is present outside the operator audience', () => {
    const hasPermission = vi.fn(() => true);
    const viewer = resolveDeviceEventViewer({
      identity: { organizationId: 'org-tenant' },
      isInstanceOperator: false,
      isOperatorAudience: false,
      hasPermission,
    });

    expect(viewer).toEqual({ organizationId: 'org-tenant', canReadJobs: false });
    expect(hasPermission).not.toHaveBeenCalled();
  });

  it('preserves canReadJobs gating on isInstanceOperator and job:read', () => {
    expect(
      resolveDeviceEventViewer(
        makeViewerContext('org-operator', {
          isInstanceOperator: true,
          isOperatorAudience: true,
          permissions: ['job:read'],
        }),
      ),
    ).toEqual({ organizationId: 'org-operator', canReadJobs: true });

    expect(
      resolveDeviceEventViewer(
        makeViewerContext('org-staff', {
          isInstanceOperator: false,
          isOperatorAudience: true,
          permissions: ['admin.servers:read', 'job:read'],
        }),
      ),
    ).toEqual({ organizationId: null, canReadJobs: false });
  });
});

describe('EventsController.streamDeviceEvents', () => {
  it('delivers only the subscriber org events; never null-org pool devices', () => {
    const { deviceEvents$, received } = setup('org-a');

    deviceEvents$.next(makeEvent(null, 'pool-device'));
    deviceEvents$.next(makeEvent('org-b', 'other-org-device'));
    deviceEvents$.next(makeEvent('org-a', 'own-device'));

    expect(received).toEqual(['own-device']);
  });

  it('delivers all events to an unscoped subscriber', () => {
    const { deviceEvents$, received } = setup(null);

    deviceEvents$.next(makeEvent(null, 'pool-device'));
    deviceEvents$.next(makeEvent('org-b', 'other-org-device'));

    expect(received).toEqual(['pool-device', 'other-org-device']);
  });

  it('delivers metadata and health events of all organizations to an operator-audience viewer with admin.servers:read', () => {
    const { deviceEvents$, received, types } = setup('org-staff', {
      isOperatorAudience: true,
      permissions: ['admin.servers:read'],
    });

    deviceEvents$.next(makeEvent(null, 'pool-device'));
    deviceEvents$.next(makeEvent('org-customer', 'customer-device', 'org-supplier'));
    deviceEvents$.next(makeHealthEvent('org-customer', 'customer-health', 'org-supplier'));
    deviceEvents$.next(makeJobEvent('org-customer', 'customer-job', 'org-supplier'));

    expect(received).toEqual(['pool-device', 'customer-device', 'customer-health']);
    expect(types).toEqual([DEVICE_METADATA_UPDATED, DEVICE_METADATA_UPDATED, DEVICE_HEALTH_RECORDED]);
  });

  it('keeps org-filtered delivery for an operator-audience viewer without admin.servers:read', () => {
    const { deviceEvents$, received } = setup('org-staff', {
      isOperatorAudience: true,
      permissions: ['admin.organizations:read'],
    });

    deviceEvents$.next(makeEvent(null, 'pool-device'));
    deviceEvents$.next(makeEvent('org-customer', 'customer-device', 'org-supplier'));
    deviceEvents$.next(makeHealthEvent('org-customer', 'customer-health', 'org-supplier'));
    deviceEvents$.next(makeEvent('org-staff', 'staff-org-device'));

    expect(received).toEqual(['staff-org-device']);
  });

  it('keeps org-filtered delivery when a non-operator caller claims admin.servers:read', () => {
    const { deviceEvents$, received } = setup('org-tenant', {
      isOperatorAudience: false,
      permissions: ['admin.servers:read'],
    });

    deviceEvents$.next(makeEvent(null, 'pool-device'));
    deviceEvents$.next(makeEvent('org-other', 'other-device'));
    deviceEvents$.next(makeHealthEvent('org-other', 'other-health'));
    deviceEvents$.next(makeEvent('org-tenant', 'own-device'));

    expect(received).toEqual(['own-device']);
  });

  it('delivers an event whose supplierId matches the subscriber org', () => {
    const { deviceEvents$, received } = setup('org-supplier');
    deviceEvents$.next(makeEvent('org-customer', 'rented-device', 'org-supplier'));
    deviceEvents$.next(makeEvent('org-customer', 'foreign-device', 'org-other'));
    expect(received).toEqual(['rented-device']);
  });

  it('delivers job step frames to an instance operator with job read regardless of org scope', () => {
    const { deviceEvents$, types } = setup('org-operator', {
      isInstanceOperator: true,
      isOperatorAudience: true,
      permissions: ['job:read'],
    });
    deviceEvents$.next(makeJobEvent('org-customer', 'rented-device', 'org-supplier'));
    expect(types).toEqual([JOB_EVENT_RECORDED]);
  });

  it('withholds job step frames from a customer or supplier member while metadata frames still arrive', () => {
    const { deviceEvents$, types } = setup('org-supplier');
    deviceEvents$.next(makeJobEvent('org-customer', 'rented-device', 'org-supplier'));
    deviceEvents$.next(makeEvent('org-customer', 'rented-device', 'org-supplier'));
    expect(types).toEqual([DEVICE_METADATA_UPDATED]);
  });

  it('withholds job step frames another organization requested from an operator without job read', () => {
    const { deviceEvents$, types } = setup('org-operator', {
      isInstanceOperator: true,
      isOperatorAudience: true,
      permissions: [],
    });
    deviceEvents$.next(makeJobEvent('org-customer', 'rented-device', null));
    expect(types).toEqual([]);
  });

  it('never puts organizationId or supplierId on the wire', () => {
    const deviceEvents$ = new Subject<DeviceEvent>();
    const redisPubSub = { deviceEvents$ } as unknown as RedisPubSubService;
    const contextService = { identity: undefined } as unknown as ContextService;
    const logger = { log: () => {} } as unknown as LoggerService;
    const controller = new EventsController(redisPubSub, contextService, logger);
    const frames: unknown[] = [];
    controller.streamDeviceEvents().subscribe((msg) => frames.push(JSON.parse(msg.data)));
    deviceEvents$.next(makeEvent('org-a', 'd-1', 'org-b'));
    expect(frames[0]).toEqual({
      type: DEVICE_METADATA_UPDATED,
      deviceId: 'd-1',
      deploymentId: null,
      status: 'inventory',
      powerStatus: null,
    });
  });
});

describe('EventsController.streamNotificationPings', () => {
  function subscribe(identity: { authType: AuthType } | undefined, userId: string) {
    const notificationPings$ = new Subject<NotificationPing>();
    const redisPubSub = { notificationPings$ } as unknown as RedisPubSubService;
    const contextService = { identity, userId } as unknown as ContextService;
    const logger = { log: () => {} } as unknown as LoggerService;
    const controller = new EventsController(redisPubSub, contextService, logger);
    const frames: unknown[] = [];
    let completed = false;
    controller.streamNotificationPings().subscribe({
      next: (msg) => frames.push(JSON.parse(msg.data)),
      complete: () => {
        completed = true;
      },
    });
    return { notificationPings$, frames, isCompleted: () => completed };
  }

  it("delivers only the session user's own pings as notifications.changed", () => {
    const { notificationPings$, frames, isCompleted } = subscribe({ authType: AuthType.Session }, 'user-a');

    notificationPings$.next({ userId: 'user-b' });
    notificationPings$.next({ userId: 'user-a' });
    notificationPings$.next({ userId: 'user-c' });

    expect(frames).toEqual([{ type: NOTIFICATION_SSE_EVENT_TYPE }]);
    expect(isCompleted()).toBe(false);
  });

  it('forwards an urgent alert payload on notifications.changed', () => {
    const { notificationPings$, frames } = subscribe({ authType: AuthType.Session }, 'user-a');
    const alert: NotificationPingAlert = {
      id: 'n-urgent',
      organizationId: 'org-1',
      type: 'provision.failed',
      title: 'Provisioning failed',
      body: 'Timed out',
      href: '/deployments/dep-1',
      severity: 'error',
    };

    notificationPings$.next({ userId: 'user-a', alert });

    expect(frames).toEqual([{ type: NOTIFICATION_SSE_EVENT_TYPE, alert }]);
  });

  it('completes immediately with nothing for a caller with no identity', () => {
    const { notificationPings$, frames, isCompleted } = subscribe(undefined, 'user-a');

    notificationPings$.next({ userId: 'user-a' });

    expect(isCompleted()).toBe(true);
    expect(frames).toEqual([]);
  });

  it("serves an API key nothing, even its owner's pings", () => {
    const { notificationPings$, frames, isCompleted } = subscribe({ authType: AuthType.ApiKey }, 'user-a');

    notificationPings$.next({ userId: 'user-a' });

    expect(isCompleted()).toBe(true);
    expect(frames).toEqual([]);
  });
});
