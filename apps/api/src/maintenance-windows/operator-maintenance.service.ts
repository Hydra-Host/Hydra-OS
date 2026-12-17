import { Injectable, NotFoundException } from '@nestjs/common';
import type {
  OperatorEnableMaintenanceRequest,
  OperatorServerMaintenanceHistoryResponse,
  OperatorServerMaintenanceStatusResponse,
  OperatorUpdateMaintenanceRequest,
  OperatorZoneMaintenanceHistoryResponse,
  OperatorZoneMaintenanceStatusResponse,
} from '@repo/api-client';
import { sanitizeForLog } from '@repo/utils';
import { ContextService } from 'src/common/context/context.service';
import { Logger } from 'src/common/decorators/logger.decorator';
import { resolveUserEmails } from 'src/device-secret/resolve-user-emails';
import { LoggerService } from 'src/logger/logger.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { ZoneRecord } from 'src/zones/zone.record';
import { DeviceMaintenanceRecord } from './device-maintenance.record';
import { MaintenanceServerRecord } from './maintenance-server.record';
import { presentServerWindow, presentZoneWindow, userIdsOf } from './maintenance-window.presenter';
import type { MaintenanceWindowPatch } from './maintenance-window.shared';
import { ZoneMaintenanceRecord } from './zone-maintenance.record';

function toPatch(body: OperatorUpdateMaintenanceRequest): MaintenanceWindowPatch {
  return {
    reason: body.reason,
    message: body.message,
    expectedEndAt: body.expectedEndAt ? new Date(body.expectedEndAt) : body.expectedEndAt === null ? null : undefined,
  };
}

// Operator cross-tenant writes: the windows are instance-wide rows, gated on the operator audience and a core operator key.
@Injectable()
export class OperatorMaintenanceService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly contextService: ContextService,
    @Logger(OperatorMaintenanceService.name) private readonly logger: LoggerService,
  ) {}

  async enableServer(
    deviceId: string,
    body: OperatorEnableMaintenanceRequest,
  ): Promise<OperatorServerMaintenanceStatusResponse> {
    this.contextService.requireOperatorPermission('admin.servers', 'maintenance');
    await MaintenanceServerRecord.requireLiveUnscoped(deviceId);

    const record = await DeviceMaintenanceRecord.open(deviceId, {
      reason: body.reason,
      message: body.message,
      expectedEndAt: body.expectedEndAt ? new Date(body.expectedEndAt) : undefined,
      userId: this.contextService.userId,
    });
    this.audit(`Server ${deviceId} maintenance enabled | reason="${sanitizeForLog(body.reason)}"`);
    return { active: presentServerWindow(record, await this.emailsOf([record])) };
  }

  async disableServer(deviceId: string): Promise<OperatorServerMaintenanceStatusResponse> {
    this.contextService.requireOperatorPermission('admin.servers', 'maintenance');
    await MaintenanceServerRecord.requireLiveUnscoped(deviceId);

    const record = await DeviceMaintenanceRecord.closeActive(deviceId, this.contextService.userId);
    if (!record) throw new NotFoundException('No active maintenance found for this server');
    this.audit(`Server ${deviceId} maintenance disabled`);
    return { active: null };
  }

  async getServerStatus(deviceId: string): Promise<OperatorServerMaintenanceStatusResponse> {
    this.contextService.requireOperatorPermission('admin.servers', 'read');
    await MaintenanceServerRecord.requireLiveUnscoped(deviceId);

    const record = await DeviceMaintenanceRecord.findActive(deviceId);
    if (!record) return { active: null };
    return { active: presentServerWindow(record, await this.emailsOf([record])) };
  }

  async listServerHistory(deviceId: string): Promise<OperatorServerMaintenanceHistoryResponse> {
    this.contextService.requireOperatorPermission('admin.servers', 'read');
    await MaintenanceServerRecord.requireLiveUnscoped(deviceId);

    const records = await DeviceMaintenanceRecord.listHistory(deviceId);
    const emails = await this.emailsOf(records);
    return { records: records.map((record) => presentServerWindow(record, emails)) };
  }

  async updateServer(
    deviceId: string,
    body: OperatorUpdateMaintenanceRequest,
  ): Promise<OperatorServerMaintenanceStatusResponse> {
    this.contextService.requireOperatorPermission('admin.servers', 'maintenance');
    await MaintenanceServerRecord.requireLiveUnscoped(deviceId);

    const record = await DeviceMaintenanceRecord.updateActive(deviceId, toPatch(body));
    if (!record) throw new NotFoundException('No active maintenance found for this server');
    this.audit(`Server ${deviceId} maintenance updated`);
    return { active: presentServerWindow(record, await this.emailsOf([record])) };
  }

  async enableZone(
    zoneId: string,
    body: OperatorEnableMaintenanceRequest,
  ): Promise<OperatorZoneMaintenanceStatusResponse> {
    this.contextService.requireOperatorPermission('admin.zones', 'maintenance');
    await this.requireLiveZone(zoneId);

    const record = await ZoneMaintenanceRecord.open(zoneId, {
      reason: body.reason,
      message: body.message,
      expectedEndAt: body.expectedEndAt ? new Date(body.expectedEndAt) : undefined,
      userId: this.contextService.userId,
    });
    this.audit(`Zone ${zoneId} maintenance enabled | reason="${sanitizeForLog(body.reason)}"`);
    return { active: presentZoneWindow(record, await this.emailsOf([record])) };
  }

  async disableZone(zoneId: string): Promise<OperatorZoneMaintenanceStatusResponse> {
    this.contextService.requireOperatorPermission('admin.zones', 'maintenance');
    await this.requireLiveZone(zoneId);

    const record = await ZoneMaintenanceRecord.closeActive(zoneId, this.contextService.userId);
    if (!record) throw new NotFoundException('No active maintenance found for this zone');
    this.audit(`Zone ${zoneId} maintenance disabled`);
    return { active: null };
  }

  async getZoneStatus(zoneId: string): Promise<OperatorZoneMaintenanceStatusResponse> {
    this.contextService.requireOperatorPermission('admin.zones', 'read');
    await this.requireLiveZone(zoneId);

    const record = await ZoneMaintenanceRecord.findActive(zoneId);
    if (!record) return { active: null };
    return { active: presentZoneWindow(record, await this.emailsOf([record])) };
  }

  async listZoneHistory(zoneId: string): Promise<OperatorZoneMaintenanceHistoryResponse> {
    this.contextService.requireOperatorPermission('admin.zones', 'read');
    await this.requireLiveZone(zoneId);

    const records = await ZoneMaintenanceRecord.listHistory(zoneId);
    const emails = await this.emailsOf(records);
    return { records: records.map((record) => presentZoneWindow(record, emails)) };
  }

  async updateZone(
    zoneId: string,
    body: OperatorUpdateMaintenanceRequest,
  ): Promise<OperatorZoneMaintenanceStatusResponse> {
    this.contextService.requireOperatorPermission('admin.zones', 'maintenance');
    await this.requireLiveZone(zoneId);

    const record = await ZoneMaintenanceRecord.updateActive(zoneId, toPatch(body));
    if (!record) throw new NotFoundException('No active maintenance found for this zone');
    this.audit(`Zone ${zoneId} maintenance updated`);
    return { active: presentZoneWindow(record, await this.emailsOf([record])) };
  }

  private async requireLiveZone(zoneId: string): Promise<void> {
    const zone = await ZoneRecord.findOneUnscoped({ where: { id: zoneId, deletedAt: null } });
    if (!zone) throw new NotFoundException('Zone not found');
  }

  private emailsOf(records: Parameters<typeof userIdsOf>[0]): Promise<Map<string, string>> {
    return resolveUserEmails(this.prisma, userIdsOf(records));
  }

  private audit(message: string): void {
    const audit = this.contextService.buildAuditPayload();
    this.logger.log(`${message} | actor=${audit.triggeredByEmail} (${audit.triggeredBy})`);
  }
}
