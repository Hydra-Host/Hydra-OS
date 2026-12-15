import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { CommonModule } from 'src/common/common.module';

import { BoundEmailSender } from './bound-email-sender';
import { EmailQueueService } from './email-queue.service';
import { EMAIL_SENDER } from './email-sender';
import { EmailService } from './email.service';
import { NodemailerEmailSender } from './nodemailer-email-sender';
import { OutboundEmailProcessor } from './outbound-email.processor';
import { OUTBOUND_EMAIL_QUEUE } from './outbound-email.types';

@Module({
  imports: [CommonModule, BullModule.registerQueue({ name: OUTBOUND_EMAIL_QUEUE })],
  providers: [
    NodemailerEmailSender,
    BoundEmailSender,
    { provide: EMAIL_SENDER, useExisting: BoundEmailSender },
    EmailService,
    EmailQueueService,
    OutboundEmailProcessor,
  ],
  exports: [EmailService, EmailQueueService],
})
export class EmailModule {}
