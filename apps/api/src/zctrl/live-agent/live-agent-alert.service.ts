import type { PluginNotificationPublishInput } from '@hydrahost/plugin-sdk';
import { Injectable, Logger } from '@nestjs/common';
import { AgentSessionEventKind, LiveAgentAlertSeverity } from '@repo/database';
import {
  type AgentSessionResult,
  type JobResultEnvelope,
  LIVE_AGENT_SIGNALS_KEY,
  type LiveAgentSignals,
  liveAgentSignalsSchema,
} from '@repo/hub-zctrl-protocol';
import { findZoneSupplierRecipients, isRecord, type ZoneSupplierAudience } from '@repo/utils';
import { getErrorMessage } from 'src/common/error-utils';
import { NotificationPublisherService } from 'src/notifications/notification-publisher.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import {
  gradeLiveAgentFailure,
  isEscalated,
  LIVE_AGENT_DEVICE_REPEAT_WINDOW_MS,
  LIVE_AGENT_ZONE_WINDOW_MS,
  type LiveAgentGrade,
} from './live-agent-severity';

export const LIVE_AGENT_NOTIFICATION_TYPE = 'device.live_agent_missing';

const SESSION_KIND: Record<AgentSessionResult['kind'], AgentSessionEventKind> = {
  open: AgentSessionEventKind.OPEN,
  close: AgentSessionEventKind.CLOSE,
  rejected: AgentSessionEventKind.REJECTED,
};

const ALERT_SEVERITY: Record<LiveAgentGrade['severity'], LiveAgentAlertSeverity> = {
  security: LiveAgentAlertSeverity.SECURITY,
  ops: LiveAgentAlertSeverity.OPS,
  none: LiveAgentAlertSeverity.NONE,
};

export type SessionRecordOutcome = 'recorded' | 'unknown_device' | 'zone_mismatch';

interface AlertDevice {
  id: string;
  name: string;
  zoneId: string;
  supplierId: string | null;
}

@Injectable()
export class LiveAgentAlertService {
  private readonly logger = new Logger(LiveAgentAlertService.name);

  constructor(
    private readonly prisma: PrismaClient,
    private readonly notifications: NotificationPublisherService,
  ) {}

  // a zone records sessions only for its own devices, as the phone-home does
  async recordSession(data: AgentSessionResult): Promise<SessionRecordOutcome> {
    const device = await this.prisma.device.findUnique({
      where: { id: data.device_id, deletedAt: null },
      select: { zoneId: true },
    });
    if (!device) return 'unknown_device';
    if (device.zoneId !== data.zone_prefix) return 'zone_mismatch';
    await this.prisma.agentSessionEvent.create({
      data: {
        deviceId: data.device_id,
        zoneId: data.zone_prefix,
        zctrlInstanceId: data.zctrl_instance_id,
        kind: SESSION_KIND[data.kind],
        peerIp: data.peer_ip,
        bootId: data.boot_id,
        planId: data.plan_id,
        reason: data.reason,
        occurredAt: new Date(data.timestamp * 1000),
      },
    });
    return 'recorded';
  }

  // the failed step already passed the consumer's plan and zone gates; a broken alert never fails the result
  async onStepFailed(data: JobResultEnvelope): Promise<void> {
    const raw = isRecord(data.result) ? data.result[LIVE_AGENT_SIGNALS_KEY] : undefined;
    if (raw === undefined) return;
    const parsed = liveAgentSignalsSchema.safeParse(raw);
    if (!parsed.success) {
      this.logger.warn(`Ignoring malformed live agent signals on plan ${data.plan_id}: ${parsed.error.message}`);
      return;
    }
    try {
      await this.alert(data, parsed.data);
    } catch (error) {
      this.logger.error(`Live agent alert for device ${data.device_id} failed: ${getErrorMessage(error)}`);
    }
  }

  private async alert(data: JobResultEnvelope, signals: LiveAgentSignals): Promise<void> {
    const device = await this.prisma.device.findUnique({
      where: { id: data.device_id, deletedAt: null },
      select: { id: true, name: true, zoneId: true, supplierId: true },
    });
    if (!device || device.zoneId !== data.zone_prefix) {
      this.logger.warn(`Live agent signals for device ${data.device_id} outside zone ${data.zone_prefix}; ignoring`);
      return;
    }
    const grade = gradeLiveAgentFailure(signals);
    const escalated = isEscalated(grade.severity, await this.history(device, data.plan_id));
    const { count } = await this.prisma.liveAgentAlert.createMany({
      data: [
        {
          deviceId: device.id,
          zoneId: device.zoneId,
          planId: data.plan_id,
          stepName: data.step_name,
          attempt: data.attempt,
          severity: ALERT_SEVERITY[grade.severity],
          reason: grade.reason,
          escalated,
          signals,
        },
      ],
      skipDuplicates: true,
    });
    if (count === 0) return;
    this.logger.warn(
      `Live agent missing on device ${device.id}: ${grade.severity}${escalated ? ' (escalated)' : ''}: ${grade.reason}`,
    );
    if (grade.severity === 'none') return;
    await this.publish(device, data, signals, grade, escalated);
  }

  // a retried step of the same plan is not a repeat on the device
  private async history(
    device: AlertDevice,
    planId: string,
  ): Promise<{ devicePriorAlerts: number; zoneDevices: number }> {
    const now = Date.now();
    const graded = { not: LiveAgentAlertSeverity.NONE };
    const [devicePriorAlerts, zoneRows] = await Promise.all([
      this.prisma.liveAgentAlert.count({
        where: {
          deviceId: device.id,
          planId: { not: planId },
          severity: graded,
          createdAt: { gte: new Date(now - LIVE_AGENT_DEVICE_REPEAT_WINDOW_MS) },
        },
      }),
      this.prisma.liveAgentAlert.findMany({
        where: {
          zoneId: device.zoneId,
          severity: graded,
          createdAt: { gte: new Date(now - LIVE_AGENT_ZONE_WINDOW_MS) },
        },
        select: { deviceId: true },
        distinct: ['deviceId'],
      }),
    ]);
    const zoneDevices = new Set([...zoneRows.map((row) => row.deviceId), device.id]).size;
    return { devicePriorAlerts, zoneDevices };
  }

  private async publish(
    device: AlertDevice,
    data: JobResultEnvelope,
    signals: LiveAgentSignals,
    grade: LiveAgentGrade,
    escalated: boolean,
  ): Promise<void> {
    const audiences = await this.recipients(device);
    const security = grade.severity === 'security';
    const title = security
      ? `${escalated ? 'Repeated possible' : 'Possible'} tampering: live OS without its agent`
      : `Live agent missing${escalated ? ' again' : ''}`;
    for (const audience of audiences) {
      try {
        await this.notifications.publish(
          this.input(audience, device, data, signals, grade, { title, security, escalated }),
        );
      } catch (error) {
        this.logger.warn(`Failed to publish to supplier org ${audience.organizationId}: ${getErrorMessage(error)}`);
      }
    }
  }

  private input(
    audience: ZoneSupplierAudience,
    device: AlertDevice,
    data: JobResultEnvelope,
    signals: LiveAgentSignals,
    grade: LiveAgentGrade,
    shape: { title: string; security: boolean; escalated: boolean },
  ): PluginNotificationPublishInput {
    const loud = shape.security || shape.escalated;
    const since = new Date(signals.since_ms).toISOString();
    return {
      type: LIVE_AGENT_NOTIFICATION_TYPE,
      idempotencyKey: `live-agent:${data.plan_id}:${data.step_name}:${data.attempt}:${audience.organizationId}`,
      userIds: audience.userIds,
      organizationId: audience.organizationId,
      title: shape.title,
      body: `Device ${device.name} failed ${data.action_type} at ${data.step_name}: ${grade.reason}.`,
      href: `/dcim/servers/${device.id}`,
      details: [
        { label: 'Device', value: device.name },
        { label: 'Live address', value: signals.live_ip ?? 'unknown' },
        { label: signals.trigger === 'lost' ? 'Agent lost at' : 'Last seen without agent', value: since },
        { label: 'Answers ping', value: signals.reachable === null ? 'unknown' : String(signals.reachable) },
        {
          label: 'Agent attempts',
          value:
            signals.session_attempts === null
              ? 'unknown'
              : `${signals.session_attempts} (${signals.rejected_attempts ?? 0} refused)`,
        },
        { label: 'BMC power', value: signals.bmc_power },
      ],
      alertSeverity: loud ? 'error' : 'warning',
      threadKey: `device:${device.id}:live-agent:${audience.organizationId}`,
      channels: { inApp: true, email: loud },
    };
  }

  // the device's own supplier; a device without one falls back to every supplier in its zone
  private async recipients(device: AlertDevice): Promise<ZoneSupplierAudience[]> {
    const findMembers = (args: Parameters<Parameters<typeof findZoneSupplierRecipients>[2]>[0]) =>
      this.prisma.member.findMany(args);
    if (device.supplierId === null) {
      return findZoneSupplierRecipients(device.zoneId, (args) => this.prisma.device.findMany(args), findMembers);
    }
    const supplierId = device.supplierId;
    return findZoneSupplierRecipients(device.zoneId, async () => [{ supplierId }], findMembers);
  }
}
