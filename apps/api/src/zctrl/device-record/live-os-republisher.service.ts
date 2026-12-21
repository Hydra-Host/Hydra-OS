import { InjectQueue } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import { Queue } from 'bullmq';
import {
  DEVICE_MODEL_REPUBLISH_HOLD_MS,
  LIVE_OS_CHANGED_JOB,
  LIVE_OS_REPUBLISH_QUEUE,
  type LiveOsChangedJob,
} from './live-os-republish.types';

@Injectable()
export class LiveOsRepublisher {
  constructor(@InjectQueue(LIVE_OS_REPUBLISH_QUEUE) private readonly queue: Queue) {}

  async enqueue(job: LiveOsChangedJob): Promise<void> {
    await this.queue.add(LIVE_OS_CHANGED_JOB, job, {
      attempts: 5,
      backoff: { type: 'exponential', delay: 5_000 },
      removeOnComplete: { age: 24 * 60 * 60, count: 1_000 },
      removeOnFail: { age: 7 * 24 * 60 * 60 },
      // the hold ends as the sweep starts, so a save during a sweep queues the next one
      ...(job.level === 'device-model'
        ? {
            delay: DEVICE_MODEL_REPUBLISH_HOLD_MS,
            deduplication: {
              id: `device-model:${job.deviceModelId}`,
              ttl: DEVICE_MODEL_REPUBLISH_HOLD_MS,
              extend: true,
              replace: true,
            },
          }
        : {}),
    });
  }
}
