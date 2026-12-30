import { Module } from '@nestjs/common';
import { NotificationsModule } from 'src/notifications/notifications.module';
import { PrismaModule } from 'src/prisma/prisma.module';
import { AgentSessionRetentionCron } from './agent-session-retention.cron';
import { LiveAgentAlertService } from './live-agent-alert.service';

@Module({
  imports: [PrismaModule, NotificationsModule],
  providers: [LiveAgentAlertService, AgentSessionRetentionCron],
  exports: [LiveAgentAlertService],
})
export class LiveAgentAlertModule {}
