import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Inject, Injectable, type OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@repo/database';
import { DeviceTelemetrySync } from '@repo/lifecycle';
import { Job } from 'bullmq';
import type Redis from 'ioredis';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { REDIS_CLIENT, scanKeys } from 'src/common/redis';
import { LoggerService } from 'src/logger/logger.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import {
  DEVICE_ATOM_SCAN_COUNT,
  DEVICE_ATOM_SCAN_PATTERNS,
  DEVICE_DATA_FULL_PURGE_INTERVAL_MS,
  DEVICE_DATA_RECONCILE_INTERVAL_MS,
  DEVICE_DATA_RECONCILE_LOOKBACK_MS,
  DEVICE_DATA_RECONCILE_QUEUE,
  DEVICE_DATA_SWEEP_PAGE_SIZE,
  DEVICE_DATA_SYNC_CHUNK_SIZE,
} from './device-data-reconcile.types';
import { DeviceRecordPublisher } from './device-record-publisher.service';

// Captures zone and device id from any per-device atom key, whatever its suffix.
const DEVICE_ATOM_KEY_RE = /^([^:]+):device:([^:]+):/;

type OrphanSweepOutcome = { deleted: number; placeholders: number; failures: number };

@Injectable()
@Processor(DEVICE_DATA_RECONCILE_QUEUE)
export class DeviceDataReconcilerCron extends WorkerHost implements OnApplicationBootstrap {
  private readonly enabled: boolean;
  private lastFullPurgeAt = 0;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly publisher: DeviceRecordPublisher,
    private readonly telemetrySync: DeviceTelemetrySync,
    private readonly configService: ConfigService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    @Logger(DeviceDataReconcilerCron.name) private readonly logger: LoggerService,
  ) {
    super();
    this.enabled = this.configService.get('DEVICE_DATA_RECONCILE_ENABLED') !== 'false';
  }

  // Pause when disabled so this instance never consumes (and drops) a tick scheduled by an enabled instance.
  async onApplicationBootstrap(): Promise<void> {
    if (!this.enabled) await this.worker.pause();
  }

  async process(_job: Job): Promise<void> {
    // Throw, don't return — the worker starts before the bootstrap pause, so a disabled instance can fetch a tick; failing re-queues it for an enabled one.
    if (!this.enabled) throw new Error('Device data reconcile is disabled on this instance');

    const startTime = Date.now();
    let failed = 0;
    const fullPurge = startTime - this.lastFullPurgeAt >= DEVICE_DATA_FULL_PURGE_INTERVAL_MS;
    const lookbackCutoff = new Date(startTime - DEVICE_DATA_RECONCILE_LOOKBACK_MS);
    const tombstonedOutcome = await this.forEachZoneChunk(
      { deletedAt: { gte: lookbackCutoff }, zoneId: { not: null } },
      async (zoneId, ids) => (await this.publisher.deleteTombstones(zoneId, ids)).failed,
      'device atom teardown',
    );
    failed += tombstonedOutcome.failures;
    // Soft-deletes that never emitted the event (raw SQL) and tombstones older than the window; the hourly cadence bounds the two SCANs.
    const orphanOutcome = fullPurge ? await this.sweepOrphanedAtoms() : null;
    failed += orphanOutcome?.failures ?? 0;
    // device:{id}:telemetry is change-driven with in-memory marks, so the hourly pass corrects any atom that drifted from its row
    let telemetryLabel = '';
    if (fullPurge) {
      try {
        telemetryLabel = `, ${await this.telemetrySync.reconcile()} telemetry atom(s) corrected`;
      } catch (error) {
        failed += 1;
        this.logger.warn(`device telemetry atom reconcile failed: ${getErrorMessage(error)}`);
      }
      try {
        const intents = await this.publisher.refreshOpenBootIntents();
        failed += intents.failed;
        telemetryLabel += `, ${intents.refreshed} boot intent(s) refreshed`;
      } catch (error) {
        failed += 1;
        this.logger.warn(`boot intent refresh failed: ${getErrorMessage(error)}`);
      }
      this.lastFullPurgeAt = startTime;
    }

    const duration = Date.now() - startTime;
    const sweepLabel = orphanOutcome
      ? ` (full: ${orphanOutcome.deleted} orphan(s) withdrawn, ${orphanOutcome.placeholders} placeholder(s) kept)`
      : '';
    this.logger.debug(
      `device atom teardown sweep: ${tombstonedOutcome.done} torn down${sweepLabel}${telemetryLabel}, ${failed} failed in ${duration}ms`,
    );
    if (duration > DEVICE_DATA_RECONCILE_INTERVAL_MS) {
      this.logger.warn(
        `device atom teardown sweep took ${duration}ms, exceeding its ${DEVICE_DATA_RECONCILE_INTERVAL_MS}ms interval`,
      );
    }
  }

  // apply returns how many of its ids failed; a rejection fails the whole chunk.
  private async forEachZoneChunk(
    where: Prisma.DeviceWhereInput,
    apply: (zoneId: string, ids: string[]) => Promise<number>,
    label: string,
  ): Promise<{ done: number; failures: number }> {
    let done = 0;
    let failures = 0;
    let cursor: string | undefined;
    for (;;) {
      const page = await this.prisma.device.findMany({
        where,
        select: { id: true, zoneId: true },
        orderBy: { id: 'asc' },
        take: DEVICE_DATA_SWEEP_PAGE_SIZE,
        ...(cursor === undefined ? {} : { cursor: { id: cursor }, skip: 1 }),
      });
      if (page.length === 0) break;

      for (const [zoneId, ids] of groupIdsByZone(page)) {
        for (const chunk of chunked(ids, DEVICE_DATA_SYNC_CHUNK_SIZE)) {
          try {
            const chunkFailures = await apply(zoneId, chunk);
            failures += chunkFailures;
            done += chunk.length - chunkFailures;
          } catch (error) {
            failures += chunk.length;
            this.logger.warn(
              `${label} failed for ${chunk.length} device(s) in zone ${zoneId}: ${getErrorMessage(error)}`,
            );
          }
        }
      }

      if (page.length < DEVICE_DATA_SWEEP_PAGE_SIZE) break;
      cursor = page[page.length - 1].id;
    }
    return { done, failures };
  }

  private async sweepOrphanedAtoms(): Promise<OrphanSweepOutcome> {
    const outcome: OrphanSweepOutcome = { deleted: 0, placeholders: 0, failures: 0 };
    const keys: string[] = [];
    try {
      for (const pattern of DEVICE_ATOM_SCAN_PATTERNS) {
        keys.push(...(await scanKeys(this.redis, pattern, DEVICE_ATOM_SCAN_COUNT)));
      }
    } catch (error) {
      this.logger.warn(`orphaned device atom sweep skipped: SCAN failed: ${getErrorMessage(error)}`);
      return outcome;
    }

    const published: Array<{ id: string; zoneId: string }> = [];
    for (const key of keys) {
      const match = DEVICE_ATOM_KEY_RE.exec(key);
      if (!match) {
        this.logger.warn(`Unrecognized device atom key shape: ${key} — skipping`);
        continue;
      }
      // device:lookup:* pointers share the prefix; no scanned glob should return one, so this is defensive.
      if (match[2] === 'lookup') continue;
      published.push({ id: match[2], zoneId: match[1] });
    }
    // The same id arrives once per atom the device still has, so dedupe before chunking.
    for (const [zoneId, ids] of groupIdsByZone(published)) {
      for (const chunk of chunked([...new Set(ids)], DEVICE_DATA_SYNC_CHUNK_SIZE)) {
        // A live row published under another zone is an orphan of the scanned zone.
        let liveInZone: Set<string>;
        try {
          const rows = await this.prisma.device.findMany({
            where: { id: { in: chunk }, deletedAt: null },
            select: { id: true, zoneId: true },
          });
          liveInZone = new Set(rows.filter((row) => row.zoneId === zoneId).map((row) => row.id));
        } catch (error) {
          outcome.failures += chunk.length;
          this.logger.warn(
            `orphaned device atom sweep skipped ${chunk.length} device(s) in zone ${zoneId}: ${getErrorMessage(error)}`,
          );
          continue;
        }
        for (const deviceId of chunk) {
          if (liveInZone.has(deviceId)) continue;
          try {
            const result = await this.publisher.deleteOrphan(zoneId, deviceId);
            if (result === 'placeholder') {
              outcome.placeholders += 1;
            } else {
              outcome.deleted += 1;
            }
          } catch (error) {
            outcome.failures += 1;
            this.logger.warn(
              `orphaned device atom teardown failed for ${deviceId} in zone ${zoneId}: ${getErrorMessage(error)}`,
            );
          }
        }
      }
    }
    return outcome;
  }
}

function groupIdsByZone(devices: Array<{ id: string; zoneId: string | null }>): Map<string, string[]> {
  const byZone = new Map<string, string[]>();
  for (const device of devices) {
    if (!device.zoneId) continue;
    const ids = byZone.get(device.zoneId);
    if (ids) {
      ids.push(device.id);
    } else {
      byZone.set(device.zoneId, [device.id]);
    }
  }
  return byZone;
}

function chunked<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}
