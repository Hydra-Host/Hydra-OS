import { Injectable } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { LoggerService } from 'src/logger/logger.service';
import { PrismaClient } from 'src/prisma/prisma.client';

export const AGENT_SESSION_RETENTION_DAYS = 30;

@Injectable()
export class AgentSessionRetentionCron {
  constructor(
    private readonly prisma: PrismaClient,
    @Logger(AgentSessionRetentionCron.name) private readonly logger: LoggerService,
  ) {}

  @Cron(CronExpression.EVERY_DAY_AT_3AM, { name: 'agent-session-retention' })
  async purgeOldSessions(): Promise<void> {
    const cutoff = new Date(Date.now() - AGENT_SESSION_RETENTION_DAYS * 24 * 60 * 60 * 1000);
    try {
      const { count } = await this.prisma.agentSessionEvent.deleteMany({ where: { occurredAt: { lt: cutoff } } });
      if (count > 0)
        this.logger.log(`Purged ${count} agent session events older than ${AGENT_SESSION_RETENTION_DAYS} days`);
    } catch (error) {
      this.logger.error(`Agent session retention cleanup failed: ${getErrorMessage(error)}`);
    }
  }
}
