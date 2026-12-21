import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { ContextService } from 'src/common/context/context.service';
import { Logger } from 'src/common/decorators/logger.decorator';
import { BaremetalRecord } from 'src/devices/baremetal.record';
import { LoggerService } from 'src/logger/logger.service';
import { ZoneRecord } from 'src/zones/zone.record';
import { AgentRevokeService } from './agent-revoke.service';

@Injectable()
export class AgentRevokeRequestService {
  constructor(
    private readonly agentRevoke: AgentRevokeService,
    private readonly contextService: ContextService,
    @Logger(AgentRevokeRequestService.name) private readonly logger: LoggerService,
  ) {}

  async revokeDevice(deviceId: string): Promise<{ planId: string }> {
    const record = await BaremetalRecord.findByDeviceIdOrThrow(deviceId);
    this.contextService.requirePermission('device-agent', 'revoke');
    const { zoneId } = record.data;
    if (!zoneId) throw new BadRequestException('Device is not assigned to a zone');

    const result = await this.agentRevoke.revokeDevice({ zoneId, deviceId: record.data.id, reason: 'staff' });
    const audit = this.contextService.buildAuditPayload();
    this.logger.log(
      `Agent token revoke requested: device=${deviceId} zone=${zoneId} plan=${result.planId} actor=${audit.triggeredByEmail} (${audit.triggeredBy})`,
      result.planId,
    );
    return result;
  }

  async revokeZone(zoneId: string): Promise<{ planId: string }> {
    this.contextService.requirePermission('device-agent', 'revoke');
    const zone = await ZoneRecord.findActiveById(zoneId);
    if (!zone) throw new NotFoundException('Zone not found');

    const result = await this.agentRevoke.revokeZone({ zoneId: zone.data.id, reason: 'staff' });
    const audit = this.contextService.buildAuditPayload();
    this.logger.log(
      `Agent token revoke requested: zone=${zoneId} plan=${result.planId} actor=${audit.triggeredByEmail} (${audit.triggeredBy})`,
      result.planId,
    );
    return result;
  }
}
