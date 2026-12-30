// Unit coverage for resolveDeviceEventViewer and EventsController SSE stream filtering.
import { ForbiddenException } from '@nestjs/common';
import { DeviceEventFrameSchema, NOTIFICATION_SSE_EVENT_TYPE, type NotificationPingAlert } from '@repo/api-client';
import { NEVER, Subject } from 'rxjs';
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
import type { StreamCredentialCheck } from '../stream-credential-check';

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
  isOperatorAudience?: boolean;
  permissions?: readonly string[];
}

function makeViewerContext(organizationId: string | null, viewer: ViewerOptions = {}): DeviceEventViewerContext {
  const permissionSet = new Set(viewer.permissions ?? []);
  return {
    identity: organizationId ? { organizationId } : undefined,
    isOperatorAudience: viewer.isOperatorAudience ?? false,
    hasPermission: (resource: string, action: string) => permissionSet.has(`${resource}:${action}`),
    pushIntent: vi.fn(),
  };
}

const neverRevoked = { watch: () => NEVER } as unknown as StreamCredentialCheck;

function setup(organizationId: string | null, viewer: ViewerOptions = {}) {
  const deviceEvents$ = new Subject<DeviceEvent>();
  const redisPubSub = { deviceEvents$ } as unknown as RedisPubSubService;
  const contextService = {
    ...makeViewerContext(organizationId, viewer),
    userId: 'user-1',
  } as unknown as ContextService;
  const logger = { log: () => {} } as unknown as LoggerService;
  const controller = new EventsController(redisPubSub, contextService, neverRevoked, logger);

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
  it('throws when the context has no identity, without asking for any permission', () => {
    const hasPermission = vi.fn(() => true);

    expect(() =>
      resolveDeviceEventViewer({
        identity: undefined,
        isOperatorAudience: true,
        hasPermission,
        pushIntent: vi.fn(),
      }),
    ).toThrow(ForbiddenException);
    expect(hasPermission).not.toHaveBeenCalled();
  });

  it('throws for a caller holding neither device:read nor an operator job:read', () => {
    expect(() => resolveDeviceEventViewer(makeViewerContext('org-tenant'))).toThrow(ForbiddenException);
    expect(() => resolveDeviceEventViewer(makeViewerContext('org-tenant', { permissions: ['zone:read'] }))).toThrow(
      ForbiddenException,
    );
    expect(() =>
      resolveDeviceEventViewer(makeViewerContext('org-tenant', { isOperatorAudience: false, permissions: ['job:read'] })),
    ).toThrow(ForbiddenException);
  });

  it('records a denied device:read intent when it refuses a caller', () => {
    const context = makeViewerContext('org-tenant', { permissions: ['zone:read'] });

    expect(() => resolveDeviceEventViewer(context)).toThrow(ForbiddenException);
    expect(context.pushIntent).toHaveBeenCalledWith('device', 'read', true);
  });

  it('records no intent for an allowed caller', () => {
    const context = makeViewerContext('org-tenant', { permissions: ['device:read'] });

    resolveDeviceEventViewer(context);
    expect(context.pushIntent).not.toHaveBeenCalled();
  });

  it('scopes a device:read caller to its organization and marks it able to read devices', () => {
    const viewer = resolveDeviceEventViewer(makeViewerContext('org-tenant', { permissions: ['device:read'] }));

    expect(viewer).toEqual({ organizationId: 'org-tenant', canReadJobs: false, canReadDevices: true });
  });

  it('unscopes device events for an operator-audience caller holding admin.servers:read', () => {
    const viewer = resolveDeviceEventViewer(
      makeViewerContext('org-staff', { isOperatorAudience: true, permissions: ['admin.servers:read'] }),
    );

    expect(viewer).toEqual({ organizationId: null, canReadJobs: false, canReadDevices: true });
  });

  it('keeps org scoping for an operator-audience caller lacking admin.servers:read', () => {
    const viewer = resolveDeviceEventViewer(
      makeViewerContext('org-staff', {
        isOperatorAudience: true,
        permissions: ['admin.organizations:read', 'device:read'],
      }),
    );

    expect(viewer).toEqual({ organizationId: 'org-staff', canReadJobs: false, canReadDevices: true });
  });

  it('keeps org scoping when admin.servers:read is present outside the operator audience', () => {
    const viewer = resolveDeviceEventViewer(
      makeViewerContext('org-tenant', { isOperatorAudience: false, permissions: ['admin.servers:read', 'device:read'] }),
    );

    expect(viewer).toEqual({ organizationId: 'org-tenant', canReadJobs: false, canReadDevices: true });
  });

  it('does not count admin.servers:read outside the operator audience as device read', () => {
    expect(() =>
      resolveDeviceEventViewer(
        makeViewerContext('org-tenant', { isOperatorAudience: false, permissions: ['admin.servers:read'] }),
      ),
    ).toThrow(ForbiddenException);
  });

  it('gives an operator-audience caller with only job:read a viewer that reads jobs and no devices', () => {
    expect(
      resolveDeviceEventViewer(
        makeViewerContext('org-operator', { isOperatorAudience: true, permissions: ['job:read'] }),
      ),
    ).toEqual({ organizationId: 'org-operator', canReadJobs: true, canReadDevices: false });
  });

  it('resolves canReadJobs independently of the device scope', () => {
    expect(
      resolveDeviceEventViewer(
        makeViewerContext('org-staff', { isOperatorAudience: true, permissions: ['admin.servers:read', 'job:read'] }),
      ),
    ).toEqual({ organizationId: null, canReadJobs: true, canReadDevices: true });
  });

  it('denies canReadJobs to a caller holding job:read outside the operator audience', () => {
    expect(
      resolveDeviceEventViewer(makeViewerContext('org-tenant', { isOperatorAudience: false, permissions: ['device:read', 'job:read'] })),
    ).toEqual({ organizationId: 'org-tenant', canReadJobs: false, canReadDevices: true });
  });
});

describe('EventsController.streamDeviceEvents', () => {
  it('delivers only the subscriber org events; never null-org pool devices', () => {
    const { deviceEvents$, received } = setup('org-a', { permissions: ['device:read'] });

    deviceEvents$.next(makeEvent(null, 'pool-device'));
    deviceEvents$.next(makeEvent('org-b', 'other-org-device'));
    deviceEvents$.next(makeEvent('org-a', 'own-device'));

    expect(received).toEqual(['own-device']);
  });

  it('refuses a caller with no identity or no device or job read before it builds the stream', () => {
    expect(() => setup(null)).toThrow(ForbiddenException);
    expect(() => setup('org-a')).toThrow(ForbiddenException);
    expect(() => setup('org-a', { permissions: ['zone:read'] })).toThrow(ForbiddenException);
  });

  it('delivers job frames and no metadata or health frames to an operator that holds only job:read', () => {
    const { deviceEvents$, received, types } = setup('org-operator', {
      isOperatorAudience: true,
      permissions: ['job:read'],
    });

    deviceEvents$.next(makeEvent('org-operator', 'own-device'));
    deviceEvents$.next(makeHealthEvent('org-operator', 'own-health'));
    deviceEvents$.next(makeJobEvent('org-customer', 'customer-job', 'org-supplier'));

    expect(received).toEqual(['customer-job']);
    expect(types).toEqual([JOB_EVENT_RECORDED]);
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
      permissions: ['admin.organizations:read', 'device:read'],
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
      permissions: ['admin.servers:read', 'device:read'],
    });

    deviceEvents$.next(makeEvent(null, 'pool-device'));
    deviceEvents$.next(makeEvent('org-other', 'other-device'));
    deviceEvents$.next(makeHealthEvent('org-other', 'other-health'));
    deviceEvents$.next(makeEvent('org-tenant', 'own-device'));

    expect(received).toEqual(['own-device']);
  });

  it('delivers an event whose supplierId matches the subscriber org', () => {
    const { deviceEvents$, received } = setup('org-supplier', { permissions: ['device:read'] });
    deviceEvents$.next(makeEvent('org-customer', 'rented-device', 'org-supplier'));
    deviceEvents$.next(makeEvent('org-customer', 'foreign-device', 'org-other'));
    expect(received).toEqual(['rented-device']);
  });

  it('delivers job step frames to an operator-audience viewer with job read regardless of org scope', () => {
    const { deviceEvents$, types } = setup('org-operator', {
      isOperatorAudience: true,
      permissions: ['job:read'],
    });
    deviceEvents$.next(makeJobEvent('org-customer', 'rented-device', 'org-supplier'));
    expect(types).toEqual([JOB_EVENT_RECORDED]);
  });

  it('withholds job step frames from a customer or supplier member while metadata frames still arrive', () => {
    const { deviceEvents$, types } = setup('org-supplier', { permissions: ['device:read'] });
    deviceEvents$.next(makeJobEvent('org-customer', 'rented-device', 'org-supplier'));
    deviceEvents$.next(makeEvent('org-customer', 'rented-device', 'org-supplier'));
    expect(types).toEqual([DEVICE_METADATA_UPDATED]);
  });

  it('withholds job step frames another organization requested from an operator without job read', () => {
    const { deviceEvents$, types } = setup('org-operator', {
      isOperatorAudience: true,
      permissions: ['device:read'],
    });
    deviceEvents$.next(makeJobEvent('org-customer', 'rented-device', null));
    expect(types).toEqual([]);
  });

  it('never puts organizationId or supplierId on the wire', () => {
    const deviceEvents$ = new Subject<DeviceEvent>();
    const redisPubSub = { deviceEvents$ } as unknown as RedisPubSubService;
    const contextService = {
      ...makeViewerContext('org-a', { permissions: ['device:read'] }),
      userId: 'user-1',
    } as unknown as ContextService;
    const logger = { log: () => {} } as unknown as LoggerService;
    const controller = new EventsController(redisPubSub, contextService, neverRevoked, logger);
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

describe('EventsController.streamDeviceEvents credential recheck', () => {
  function subscribeWithRevocation() {
    const deviceEvents$ = new Subject<DeviceEvent>();
    const revoked$ = new Subject<void>();
    const watch = vi.fn(() => revoked$);
    const redisPubSub = { deviceEvents$ } as unknown as RedisPubSubService;
    const contextService = {
      ...makeViewerContext('org-a', { permissions: ['device:read'] }),
      userId: 'user-1',
    } as unknown as ContextService;
    const logger = { log: () => {} } as unknown as LoggerService;
    const check = { watch } as unknown as StreamCredentialCheck;
    const controller = new EventsController(redisPubSub, contextService, check, logger);
    const frames: unknown[] = [];
    let completed = false;
    controller.streamDeviceEvents().subscribe({
      next: (msg) => frames.push(JSON.parse(msg.data)),
      complete: () => {
        completed = true;
      },
    });
    return { deviceEvents$, revoked$, watch, frames, isCompleted: () => completed };
  }

  it('hands the viewer computed at connect to the credential check', () => {
    const { watch } = subscribeWithRevocation();

    expect(watch).toHaveBeenCalledExactlyOnceWith({
      organizationId: 'org-a',
      canReadJobs: false,
      canReadDevices: true,
    });
  });

  it('keeps the stream open until the credential check emits', () => {
    const { deviceEvents$, frames, isCompleted } = subscribeWithRevocation();

    deviceEvents$.next(makeEvent('org-a', 'd-1'));

    expect(frames).toHaveLength(1);
    expect(isCompleted()).toBe(false);
  });

  it('completes the stream and delivers nothing further once the credential check emits', () => {
    const { deviceEvents$, revoked$, frames, isCompleted } = subscribeWithRevocation();

    deviceEvents$.next(makeEvent('org-a', 'd-1'));
    revoked$.next();
    deviceEvents$.next(makeEvent('org-a', 'd-2'));

    expect(isCompleted()).toBe(true);
    expect(frames).toHaveLength(1);
  });
});

describe('EventsController.streamNotificationPings', () => {
  function subscribe(identity: { authType: AuthType } | undefined, userId: string) {
    const notificationPings$ = new Subject<NotificationPing>();
    const redisPubSub = { notificationPings$ } as unknown as RedisPubSubService;
    const contextService = { identity, userId } as unknown as ContextService;
    const logger = { log: () => {} } as unknown as LoggerService;
    const controller = new EventsController(redisPubSub, contextService, neverRevoked, logger);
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
