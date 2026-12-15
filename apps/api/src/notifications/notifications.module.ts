import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { EmailModule } from 'src/email/email.module';
import { PrismaModule } from 'src/prisma/prisma.module';

import { NotificationEmailProcessor } from './notification-email.processor';
import { NOTIFICATION_EMAIL_QUEUE } from './notification-email.types';
import { NotificationInboxService } from './notification-inbox.service';
import { NotificationPreferencesService } from './notification-preferences.service';
import { NotificationPublisherService } from './notification-publisher.service';
import { NotificationRetentionCron } from './notification-retention.cron';
import { NotificationsController } from './notifications.controller';

@Module({
  imports: [PrismaModule, EmailModule, BullModule.registerQueue({ name: NOTIFICATION_EMAIL_QUEUE })],
  providers: [
    NotificationPreferencesService,
    NotificationPublisherService,
    NotificationInboxService,
    NotificationEmailProcessor,
    NotificationRetentionCron,
  ],
  controllers: [NotificationsController],
  exports: [NotificationPublisherService],
})
export class NotificationsModule {}
