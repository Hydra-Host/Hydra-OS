import { PermanentEmailSendError } from '@hydrahost/plugin-sdk';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import { getBullMqTelemetry } from '@repo/telemetry';
import { UnrecoverableError, type Job } from 'bullmq';
import { Logger } from 'src/common/decorators/logger.decorator';
import { LoggerService } from 'src/logger/logger.service';

import { EmailService } from './email.service';
import {
  OUTBOUND_EMAIL_QUEUE,
  OutboundEmailJobSchema,
  SEND_OUTBOUND_EMAIL_JOB,
  type OutboundEmailJob,
} from './outbound-email.types';

@Injectable()
@Processor(OUTBOUND_EMAIL_QUEUE, { telemetry: getBullMqTelemetry('brokkr-hub') })
export class OutboundEmailProcessor extends WorkerHost {
  constructor(
    private readonly email: EmailService,
    @Logger(OutboundEmailProcessor.name) private readonly logger: LoggerService,
  ) {
    super();
  }

  async process(job: Pick<Job<unknown, unknown, string>, 'name' | 'data'>): Promise<void> {
    if (job.name !== SEND_OUTBOUND_EMAIL_JOB) {
      this.logger.warn(`[outbound-email] Unknown job name "${job.name}" — skipping.`);
      return;
    }

    const data = OutboundEmailJobSchema.parse(job.data);
    try {
      await this.dispatch(data);
    } catch (error) {
      if (error instanceof PermanentEmailSendError) throw new UnrecoverableError(error.message);
      throw error;
    }
  }

  private async dispatch(data: OutboundEmailJob): Promise<void> {
    switch (data.kind) {
      case 'raw':
        await this.email.sendRaw(data.message);
        break;
      case 'reservationInvite':
        await this.email.send.reservationInvite({
          from: data.from,
          emails: data.emails,
          reservationEndDate: data.reservationEndDate,
        });
        break;
      case 'organizationInvite':
        await this.email.send.organizationInvite({
          email: data.email,
          invitationId: data.invitationId,
          inviterName: data.inviterName,
          organizationName: data.organizationName,
        });
        break;
      case 'emailVerification':
        await this.email.send.emailVerification({
          email: data.email,
          code: data.code,
          firstName: data.firstName,
          expirationDate: data.expirationDate,
        });
        break;
      case 'signUpCode':
        await this.email.send.signUpCode({
          email: data.email,
          code: data.code,
          expirationDate: data.expirationDate,
        });
        break;
      case 'passwordReset':
        await this.email.send.passwordReset({
          email: data.email,
          firstName: data.firstName,
          url: data.url,
        });
        break;
      case 'existingAccountSignUp':
        await this.email.send.existingAccountSignUp({
          email: data.email,
          firstName: data.firstName,
        });
        break;
      default: {
        const _exhaustive: never = data;
        return _exhaustive;
      }
    }
  }
}
