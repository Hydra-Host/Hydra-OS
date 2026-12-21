import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Inject, Injectable } from '@nestjs/common';
import { Prisma } from '@repo/database';
import { getBullMqTelemetry } from '@repo/telemetry';
import { Job } from 'bullmq';
import type Redis from 'ioredis';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { ConfigAtomWriter, REDIS_CLIENT, scanKeys } from 'src/common/redis';
import { devicePointers, deviceRecord } from 'src/common/redis/redis-keys';
import { LoggerService } from 'src/logger/logger.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import type { z } from 'zod';
import { DeviceRecordPublisher, PUBLISHED_DEVICE_ROLES } from './device-record-publisher.service';
import {
  LIVE_OS_CHANGED_JOB,
  LIVE_OS_REPUBLISH_ALL_JOB,
  LIVE_OS_REPUBLISH_BATCH,
  LIVE_OS_REPUBLISH_QUEUE,
  LiveOsChangedJobSchema,
  PointerKeysSchema,
  RecordEnvelopeSchema,
} from './live-os-republish.types';

const PUBLISHABLE: Prisma.DeviceWhereInput = {
  deletedAt: null,
  zoneId: { not: null },
  OR: [{ role: null }, { role: { in: [...PUBLISHED_DEVICE_ROLES] } }],
};

@Injectable()
@Processor(LIVE_OS_REPUBLISH_QUEUE, { telemetry: getBullMqTelemetry('brokkr-hub') })
export class LiveOsRepublishConsumer extends WorkerHost {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly publisher: DeviceRecordPublisher,
    private readonly atomWriter: ConfigAtomWriter,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    @Logger(LiveOsRepublishConsumer.name) private readonly logger: LoggerService,
  ) {
    super();
  }

  async process(job: Job<unknown, unknown, string>): Promise<void> {
    if (job.name === LIVE_OS_REPUBLISH_ALL_JOB) {
      await this.republishWhere(PUBLISHABLE);
      return;
    }
    if (job.name !== LIVE_OS_CHANGED_JOB) {
      this.logger.warn(`[live-os-republish] Unknown job name "${job.name}" — skipping.`);
      return;
    }
    const data = LiveOsChangedJobSchema.parse(job.data);
    switch (data.level) {
      case 'device':
        await this.publisher.writeForDevice(data.deviceId);
        return;
      case 'zone':
        await this.republishZone(data.zoneId);
        return;
      case 'device-model':
        await this.republishWhere({ ...PUBLISHABLE, deviceModelId: data.deviceModelId });
        return;
      case 'platform': {
        const zones = await this.prisma.zone.findMany({
          where: { liveLayerId: null, deletedAt: null },
          select: { id: true },
        });
        for (const zone of zones) await this.republishZone(zone.id);
        return;
      }
      default: {
        const unhandled: never = data;
        throw new Error(`Unhandled live OS level: ${JSON.stringify(unhandled)}`);
      }
    }
  }

  private async republishZone(zoneId: string): Promise<void> {
    await this.republishWhere({
      ...PUBLISHABLE,
      zoneId,
      AND: [{ OR: [{ server: null }, { server: { liveLayerId: null } }] }],
    });
    await this.deleteZonePlaceholders(zoneId);
  }

  private async republishWhere(where: Prisma.DeviceWhereInput): Promise<void> {
    let cursor: string | undefined;
    for (;;) {
      const page = await this.prisma.device.findMany({
        where,
        select: { id: true },
        orderBy: { id: 'asc' },
        take: LIVE_OS_REPUBLISH_BATCH,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      for (const device of page) {
        try {
          await this.publisher.writeForDevice(device.id);
        } catch (error) {
          this.logger.warn(`[live-os-republish] republish failed for ${device.id}: ${getErrorMessage(error)}`);
        }
      }
      if (page.length < LIVE_OS_REPUBLISH_BATCH) return;
      cursor = page[page.length - 1]?.id;
    }
  }

  // the zone controller renders a fresh placeholder on its next miss, which carries the new default
  private async deleteZonePlaceholders(zoneId: string): Promise<void> {
    const prefix = `${zoneId}:`;
    for (const key of await scanKeys(this.redis, `${prefix}${deviceRecord('*')}`, 500)) {
      const recordKey = key.slice(prefix.length);
      let envelope: z.infer<typeof RecordEnvelopeSchema> | null;
      try {
        envelope = await this.atomWriter.readJson(zoneId, recordKey, RecordEnvelopeSchema);
      } catch (error) {
        this.logger.warn(`[live-os-republish] skipped unreadable record ${key}: ${getErrorMessage(error)}`);
        continue;
      }
      if (!envelope?.value.is_placeholder) continue;
      const trackingKey = devicePointers(envelope.value.id);
      let pointerKeys: string[] = [];
      try {
        pointerKeys = (await this.atomWriter.readJson(zoneId, trackingKey, PointerKeysSchema)) ?? [];
      } catch (error) {
        this.logger.warn(
          `[live-os-republish] pointer list unreadable for ${envelope.value.id}: ${getErrorMessage(error)}`,
        );
      }
      // a placeholder shares pointer keys with the real device that later claims them
      await this.atomWriter.deleteKeysIfValue(zoneId, pointerKeys, envelope.value.id);
      await this.atomWriter.writeMulti(zoneId, [
        { op: 'del', key: recordKey },
        { op: 'del', key: trackingKey },
      ]);
    }
  }
}
