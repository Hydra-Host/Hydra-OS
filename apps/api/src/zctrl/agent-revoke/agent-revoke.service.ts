import { randomUUID } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import type { AgentRevokePayload } from '@repo/hub-zctrl-protocol';
import { Logger } from 'src/common/decorators/logger.decorator';
import { LoggerService } from 'src/logger/logger.service';
import { ZctrlQueueService } from '../queue/zctrl-queue.service';

type AgentRevokeReason = AgentRevokePayload['reason'];

@Injectable()
export class AgentRevokeService {
  constructor(
    private readonly zctrlQueueService: ZctrlQueueService,
    @Logger(AgentRevokeService.name) private readonly logger: LoggerService,
  ) {}

  async revokeDevice(args: {
    zoneId: string;
    deviceId: string;
    reason: AgentRevokeReason;
  }): Promise<{ planId: string }> {
    const payload: AgentRevokePayload = { scope: 'device', device_id: args.deviceId, reason: args.reason };
    return this.enqueue(args.zoneId, payload, args.deviceId);
  }

  // the zone id rides in the device slot of the job, as the network scan does
  async revokeZone(args: { zoneId: string; reason: AgentRevokeReason }): Promise<{ planId: string }> {
    const payload: AgentRevokePayload = { scope: 'zone', reason: args.reason };
    return this.enqueue(args.zoneId, payload, args.zoneId);
  }

  private async enqueue(zoneId: string, payload: AgentRevokePayload, slotId: string): Promise<{ planId: string }> {
    const planId = randomUUID();
    await this.zctrlQueueService.enqueueSagaJob(zoneId, 'agent_revoke', planId, payload, slotId);
    this.logger.log(
      `agent_revoke enqueued: scope=${payload.scope} zone=${zoneId} reason=${payload.reason} planId=${planId}`,
      planId,
    );
    return { planId };
  }
}
