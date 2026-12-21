import { BullModule, InjectQueue } from '@nestjs/bullmq';
import { Inject, Module, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DeviceTelemetrySync } from '@repo/lifecycle';
import { Queue } from 'bullmq';
import type Redis from 'ioredis';
import { REDIS_CLIENT, RedisModule } from 'src/common/redis';
import { PrismaModule } from 'src/prisma/prisma.module';
import {
  DEVICE_DATA_RECONCILE_JOB,
  DEVICE_DATA_RECONCILE_QUEUE,
  DEVICE_DATA_RECONCILE_SCHEDULE,
} from './device-data-reconcile.types';
import { DeviceDataReconcilerCron } from './device-data-reconciler.cron';
import { DeviceRecordPublisher } from './device-record-publisher.service';
import { DeviceResolverService } from './device-resolver.service';
import { IdentifierOwnershipService } from './identifier-ownership.service';
import { LiveOsRepublishConsumer } from './live-os-republish.consumer';
import {
  LIVE_OS_REPUBLISH_ALL_JOB,
  LIVE_OS_REPUBLISH_ALL_MARKER,
  LIVE_OS_REPUBLISH_QUEUE,
} from './live-os-republish.types';
import { LiveOsRepublisher } from './live-os-republisher.service';
import { LiveOsReader } from './live-os.reader';
import { ZoneLiveOsStore } from './zone-live-os.store';

@Module({
  imports: [
    PrismaModule,
    RedisModule,
    BullModule.registerQueue({ name: DEVICE_DATA_RECONCILE_QUEUE }),
    BullModule.registerQueue({ name: LIVE_OS_REPUBLISH_QUEUE }),
  ],
  providers: [
    IdentifierOwnershipService,
    DeviceRecordPublisher,
    DeviceResolverService,
    DeviceDataReconcilerCron,
    LiveOsReader,
    LiveOsRepublisher,
    LiveOsRepublishConsumer,
    ZoneLiveOsStore,
  ],
  exports: [DeviceRecordPublisher, DeviceResolverService, LiveOsReader, LiveOsRepublisher, ZoneLiveOsStore],
})
export class DeviceRecordModule implements OnModuleInit {
  constructor(
    @InjectQueue(DEVICE_DATA_RECONCILE_QUEUE) private readonly queue: Queue,
    private readonly configService: ConfigService,
    @InjectQueue(LIVE_OS_REPUBLISH_QUEUE) private readonly liveOsQueue: Queue,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly dataSync: DeviceTelemetrySync,
  ) {}

  async onModuleInit(): Promise<void> {
    void this.dataSync.backfill();
    if ((await this.redis.set(LIVE_OS_REPUBLISH_ALL_MARKER, String(Date.now()), 'NX')) === 'OK') {
      try {
        await this.liveOsQueue.add(
          LIVE_OS_REPUBLISH_ALL_JOB,
          {},
          { removeOnComplete: true, removeOnFail: { age: 86400 } },
        );
      } catch (error) {
        // release the claim so the next boot enqueues the one-shot republish again
        await this.redis.del(LIVE_OS_REPUBLISH_ALL_MARKER);
        throw error;
      }
    }
    if (this.configService.get('DEVICE_DATA_RECONCILE_ENABLED') === 'false') return;
    await this.queue.upsertJobScheduler(
      DEVICE_DATA_RECONCILE_JOB,
      { pattern: DEVICE_DATA_RECONCILE_SCHEDULE },
      {
        name: DEVICE_DATA_RECONCILE_JOB,
        opts: {
          attempts: 3,
          backoff: { type: 'fixed', delay: 5000 },
          removeOnComplete: { count: 10 },
          removeOnFail: { age: 86400 },
        },
      },
    );
  }
}
