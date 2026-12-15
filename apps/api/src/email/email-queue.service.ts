import { InjectQueue } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import { Queue, type JobsOptions } from 'bullmq';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { LoggerService } from 'src/logger/logger.service';

import {
  DEFAULT_OUTBOUND_EMAIL_JOB_OPTIONS,
  OUTBOUND_EMAIL_QUEUE,
  SEND_OUTBOUND_EMAIL_JOB,
  type OutboundEmailJobInput,
} from './outbound-email.types';

@Injectable()
export class EmailQueueService {
  constructor(
    @InjectQueue(OUTBOUND_EMAIL_QUEUE) private readonly queue: Queue,
    @Logger(EmailQueueService.name) private readonly logger: LoggerService,
  ) {}

  async enqueue(job: OutboundEmailJobInput, options?: JobsOptions): Promise<void> {
    await this.queue.add(SEND_OUTBOUND_EMAIL_JOB, job, {
      ...DEFAULT_OUTBOUND_EMAIL_JOB_OPTIONS,
      ...options,
    });
  }

  async enqueueBestEffort(job: OutboundEmailJobInput, options?: JobsOptions, failureContext?: string): Promise<void> {
    try {
      await this.enqueue(job, options);
    } catch (error) {
      const context = failureContext ? ` ${failureContext}` : '';
      this.logger.warn(`Failed to enqueue outbound email (${job.kind})${context}: ${getErrorMessage(error)}`);
    }
  }
}
