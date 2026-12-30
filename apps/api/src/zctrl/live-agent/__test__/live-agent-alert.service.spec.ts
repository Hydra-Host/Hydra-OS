// The hub side of a missing live agent: session events and graded alerts are stored only for a device of the sending
// zone, an alert is published once per failed attempt, and its loudness follows the grade. Prisma and the publisher are fakes.
import type { JobResultEnvelope, LiveAgentSignals } from '@repo/hub-zctrl-protocol';
import { NotificationPublisherService } from 'src/notifications/notification-publisher.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LIVE_AGENT_NOTIFICATION_TYPE, LiveAgentAlertService } from '../live-agent-alert.service';

const DEVICE = 'dev-1';
const ZONE = 'zone-1';
const SUPPLIER = 'org-supplier';

function signals(overrides: Partial<LiveAgentSignals> = {}): LiveAgentSignals {
  return {
    trigger: 'never_connected',
    since_ms: 1_767_225_600_000,
    live_ip: '10.9.0.7',
    reachable: true,
    session_attempts: 0,
    rejected_attempts: 0,
    bmc_power: 'on',
    rebooted: false,
    ...overrides,
  };
}

function failed(result: Record<string, unknown> | null, overrides: Partial<JobResultEnvelope> = {}): JobResultEnvelope {
  return {
    plan_id: 'plan-1',
    step_name: 'wait_for_brokkr_live',
    status: 'failed',
    device_id: DEVICE,
    zone_prefix: ZONE,
    event_type: 'job_failed',
    action_type: 'provision',
    result,
    attempt: 0,
    ...overrides,
  };
}

function fakes() {
  const prisma = {
    device: {
      findUnique: vi.fn(async () => ({ id: DEVICE, name: 'gpu-01', zoneId: ZONE, supplierId: SUPPLIER })),
      findMany: vi.fn(async () => []),
    },
    member: { findMany: vi.fn(async () => [{ organizationId: SUPPLIER, user: { id: 'user-1' } }]) },
    agentSessionEvent: { create: vi.fn(async () => ({})) },
    liveAgentAlert: {
      count: vi.fn(async () => 0),
      findMany: vi.fn(async (): Promise<Array<{ deviceId: string }>> => []),
      createMany: vi.fn(async () => ({ count: 1 })),
    },
  };
  const notifications = { publish: vi.fn(async () => {}) };
  const service = new LiveAgentAlertService(
    prisma as unknown as PrismaClient,
    notifications as unknown as NotificationPublisherService,
  );
  return { prisma, notifications, service };
}

describe('LiveAgentAlertService.recordSession', () => {
  const event = {
    device_id: DEVICE,
    zone_prefix: ZONE,
    zctrl_instance_id: 'zc-a',
    kind: 'rejected' as const,
    peer_ip: '10.9.0.7',
    boot_id: null,
    plan_id: 'plan-1',
    reason: 'peer_mismatch',
    timestamp: 1_767_225_600.5,
  };

  it('stores the event for a device of the sending zone', async () => {
    const { prisma, service } = fakes();

    await expect(service.recordSession(event)).resolves.toBe('recorded');

    expect(prisma.agentSessionEvent.create).toHaveBeenCalledExactlyOnceWith({
      data: {
        deviceId: DEVICE,
        zoneId: ZONE,
        zctrlInstanceId: 'zc-a',
        kind: 'REJECTED',
        peerIp: '10.9.0.7',
        bootId: null,
        planId: 'plan-1',
        reason: 'peer_mismatch',
        occurredAt: new Date(1_767_225_600_500),
      },
    });
  });

  it('refuses an event about a device of another zone', async () => {
    const { prisma, service } = fakes();

    await expect(service.recordSession({ ...event, zone_prefix: 'zone-2' })).resolves.toBe('zone_mismatch');

    expect(prisma.agentSessionEvent.create).not.toHaveBeenCalled();
  });

  it('skips an unknown device', async () => {
    const { prisma, service } = fakes();
    prisma.device.findUnique.mockResolvedValueOnce(null as never);

    await expect(service.recordSession(event)).resolves.toBe('unknown_device');
    expect(prisma.agentSessionEvent.create).not.toHaveBeenCalled();
  });
});

describe('LiveAgentAlertService.onStepFailed', () => {
  let f: ReturnType<typeof fakes>;

  beforeEach(() => {
    f = fakes();
  });

  it('stores a security alert and tells the device supplier by email', async () => {
    await f.service.onStepFailed(failed({ os_ready: false, live_agent_signals: signals() }));

    expect(f.prisma.liveAgentAlert.createMany).toHaveBeenCalledExactlyOnceWith({
      data: [
        expect.objectContaining({
          deviceId: DEVICE,
          zoneId: ZONE,
          planId: 'plan-1',
          stepName: 'wait_for_brokkr_live',
          attempt: 0,
          severity: 'SECURITY',
          escalated: false,
          signals: signals(),
        }),
      ],
      skipDuplicates: true,
    });
    expect(f.notifications.publish).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        type: LIVE_AGENT_NOTIFICATION_TYPE,
        userIds: ['user-1'],
        organizationId: SUPPLIER,
        title: 'Possible tampering: live OS without its agent',
        alertSeverity: 'error',
        channels: { inApp: true, email: true },
        idempotencyKey: `live-agent:plan-1:wait_for_brokkr_live:0:${SUPPLIER}`,
      }),
    );
  });

  it('keeps a first ops alert in the inbox as a warning', async () => {
    await f.service.onStepFailed(failed({ live_agent_signals: signals({ reachable: false }) }));

    expect(f.notifications.publish).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        title: 'Live agent missing',
        alertSeverity: 'warning',
        channels: { inApp: true, email: false },
      }),
    );
  });

  it('escalates an ops alert that repeats on the device to an emailed error', async () => {
    f.prisma.liveAgentAlert.count.mockResolvedValueOnce(1);

    await f.service.onStepFailed(failed({ live_agent_signals: signals({ reachable: false }) }));

    expect(f.prisma.liveAgentAlert.createMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: [expect.objectContaining({ severity: 'OPS', escalated: true })] }),
    );
    expect(f.notifications.publish).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ title: 'Live agent missing again', alertSeverity: 'error', channels: { inApp: true, email: true } }),
    );
  });

  it('counts only alerts of other plans as a repeat on the device', async () => {
    await f.service.onStepFailed(failed({ live_agent_signals: signals() }));

    expect(f.prisma.liveAgentAlert.count).toHaveBeenCalledWith({
      where: expect.objectContaining({ deviceId: DEVICE, planId: { not: 'plan-1' }, severity: { not: 'NONE' } }),
    });
  });

  it('escalates a security alert when other devices of the zone failed the same way', async () => {
    f.prisma.liveAgentAlert.findMany.mockResolvedValueOnce([{ deviceId: 'dev-2' }, { deviceId: 'dev-3' }]);

    await f.service.onStepFailed(failed({ live_agent_signals: signals() }));

    expect(f.notifications.publish).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ title: 'Repeated possible tampering: live OS without its agent' }),
    );
  });

  it('stores a powered-off device without alerting anyone', async () => {
    await f.service.onStepFailed(failed({ live_agent_signals: signals({ bmc_power: 'off' }) }));

    expect(f.prisma.liveAgentAlert.createMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: [expect.objectContaining({ severity: 'NONE', escalated: false })] }),
    );
    expect(f.notifications.publish).not.toHaveBeenCalled();
  });

  it('does not alert twice for a replayed result', async () => {
    f.prisma.liveAgentAlert.createMany.mockResolvedValueOnce({ count: 0 });

    await f.service.onStepFailed(failed({ live_agent_signals: signals() }));

    expect(f.notifications.publish).not.toHaveBeenCalled();
  });

  it('ignores signals about a device of another zone', async () => {
    await f.service.onStepFailed(failed({ live_agent_signals: signals() }, { zone_prefix: 'zone-2' }));

    expect(f.prisma.liveAgentAlert.createMany).not.toHaveBeenCalled();
    expect(f.notifications.publish).not.toHaveBeenCalled();
  });

  it('does nothing for a failure without signals or with malformed ones', async () => {
    await f.service.onStepFailed(failed({ os_ready: false }));
    await f.service.onStepFailed(failed(null));
    await f.service.onStepFailed(failed({ live_agent_signals: { trigger: 'never_connected' } }));

    expect(f.prisma.device.findUnique).not.toHaveBeenCalled();
    expect(f.prisma.liveAgentAlert.createMany).not.toHaveBeenCalled();
  });

  it('falls back to every supplier of the zone for a device without one', async () => {
    f.prisma.device.findUnique.mockResolvedValueOnce({ id: DEVICE, name: 'gpu-01', zoneId: ZONE, supplierId: null } as never);
    f.prisma.device.findMany.mockResolvedValueOnce([{ supplierId: 'org-a' }] as never);
    f.prisma.member.findMany.mockResolvedValueOnce([{ organizationId: 'org-a', user: { id: 'user-a' } }]);

    await f.service.onStepFailed(failed({ live_agent_signals: signals() }));

    expect(f.notifications.publish).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ organizationId: 'org-a', userIds: ['user-a'] }),
    );
  });

  it('never fails the result when storing the alert throws', async () => {
    f.prisma.liveAgentAlert.createMany.mockRejectedValueOnce(new Error('db down'));

    await expect(f.service.onStepFailed(failed({ live_agent_signals: signals() }))).resolves.toBeUndefined();
  });
});
