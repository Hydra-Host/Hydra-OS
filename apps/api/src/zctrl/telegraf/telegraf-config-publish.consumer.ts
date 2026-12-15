import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import {
  TELEGRAF_CONFIG_PUBLISH_JOB,
  TELEGRAF_CONFIG_PUBLISH_QUEUE,
  TELEGRAF_DEVICES_CHANGED_JOB,
  telegrafConfigPublishJobSchema,
  telegrafDevicesChangedJobSchema,
} from '@repo/monitoring-common';
import { getBullMqTelemetry } from '@repo/telemetry';
import { Job } from 'bullmq';
import { Logger } from 'src/common/decorators/logger.decorator';
import { LoggerService } from 'src/logger/logger.service';
import { MonitoringEventsService } from './monitoring-events.service';
import { TelegrafConfigPublisherService } from './telegraf-config-publisher.service';

// A settings writer enqueues here after saving a zone's settings rows or changing a device's telemetry atom.
@Injectable()
@Processor(TELEGRAF_CONFIG_PUBLISH_QUEUE, { telemetry: getBullMqTelemetry('brokkr-hub') })
export class TelegrafConfigPublishConsumer extends WorkerHost {
  constructor(
    private readonly publisher: TelegrafConfigPublisherService,
    private readonly events: MonitoringEventsService,
    @Logger(TelegrafConfigPublishConsumer.name) private readonly logger: LoggerService,
  ) {
    super();
  }

  async process(job: Job<unknown, unknown, string>): Promise<void> {
    if (job.name === TELEGRAF_DEVICES_CHANGED_JOB) {
      const changed = telegrafDevicesChangedJobSchema.safeParse(job.data);
      if (!changed.success) {
        this.logger.warn(`Malformed device change job ${job.id ?? ''}: ${changed.error.message}`);
        return;
      }
      await this.events.devicesChanged(changed.data.zoneId, changed.data.deviceIds);
      return;
    }
    if (job.name !== TELEGRAF_CONFIG_PUBLISH_JOB) {
      this.logger.warn(`Unknown telegraf config publish job "${job.name}", skipping`);
      return;
    }
    const parsed = telegrafConfigPublishJobSchema.safeParse(job.data);
    if (!parsed.success) {
      this.logger.warn(`Malformed telegraf config publish job ${job.id ?? ''}: ${parsed.error.message}`);
      return;
    }
    await this.publisher.publishZone(parsed.data.zoneId);
  }
}
