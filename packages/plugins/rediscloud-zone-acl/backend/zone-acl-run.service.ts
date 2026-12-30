import { randomUUID } from 'node:crypto';

import {
  getPluginConfigToken,
  PLUGIN_PRISMA_CLIENT,
  PLUGIN_REDIS_CLIENT,
  PLUGIN_REQUEST_CONTEXT,
  type PluginRedisClient,
  type PluginRequestContext,
  type PluginSecretActor,
} from '@hydrahost/plugin-sdk';
import { ConflictException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import type { PrismaClient } from '@repo/database';
import { getErrorMessage } from '@repo/utils';
import { z } from 'zod';

import {
  type LastRun,
  LastRunSchema,
  type Message,
  type ReconcileResult,
  type RedisCloudZoneAclConfig,
  type Run,
  RunSchema,
  type RunStarted,
  type RunTrigger,
  type Status,
  type ZoneList,
} from '../schemas';
import { ZoneAclLedgerRepository } from './zone-acl-ledger.repository';
import { ZoneAclProvisionerService } from './zone-acl-provisioner.service';
import { ReconcileStoppedError, ZoneAclReconciler } from './zone-acl-reconciler.service';

const REDISCLOUD_ZONE_ACL_CONFIG_TOKEN = getPluginConfigToken('rediscloud-zone-acl');

// never released, so a replica whose timer fires late cannot repeat the tick;
// the ttl is below the daily interval, also on a 23-hour daylight-saving day
const CRON_TICK_LOCK = { key: 'cron-lock:zone-acl-reconcile', ttlSeconds: 22 * 60 * 60 };

const RUN_LOCK_KEY = 'run-lock:zone-acl';
const RUN_STATE_KEY = 'run-state:zone-acl';
const CANCEL_KEY = 'cancel:zone-acl';
const LAST_RUN_KEY = 'last-run:zone-acl';

const RUN_LOCK_TTL_SECONDS = 15 * 60;
const RUN_HEARTBEAT_INTERVAL_MS = 5 * 60 * 1000;
const CANCEL_POLL_INTERVAL_MS = 5_000;
const LAST_RUN_TTL_SECONDS = 30 * 24 * 60 * 60;

const CancelRequestSchema = z.object({
  startedAt: z.string(),
  requestedBy: z.string(),
});

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

@Injectable()
export class ZoneAclRunService {
  private readonly logger = new Logger(ZoneAclRunService.name);

  constructor(
    @Inject(PLUGIN_PRISMA_CLIENT) private readonly db: PrismaClient,
    @Inject(ZoneAclReconciler) private readonly reconciler: ZoneAclReconciler,
    @Inject(ZoneAclProvisionerService) private readonly provisioner: ZoneAclProvisionerService,
    @Inject(ZoneAclLedgerRepository) private readonly ledger: ZoneAclLedgerRepository,
    @Inject(REDISCLOUD_ZONE_ACL_CONFIG_TOKEN) private readonly config: RedisCloudZoneAclConfig,
    @Inject(PLUGIN_REQUEST_CONTEXT) private readonly ctx: PluginRequestContext,
    @Inject(PLUGIN_REDIS_CLIENT) private readonly redis: PluginRedisClient,
  ) {}

  async startZone(zoneId: string): Promise<RunStarted> {
    const zone = await this.db.zone.findUnique({ where: { id: zoneId }, select: { deletedAt: true } });
    if (!zone || zone.deletedAt !== null) {
      throw new NotFoundException(`Zone ${zoneId} not found`);
    }
    return { run: await this.startManual(zoneId) };
  }

  async cancel(): Promise<Message> {
    const running = await this.readRunning();
    if (running === null) {
      throw new NotFoundException('No RedisCloud zone-ACL run is in progress.');
    }
    await this.redis.set(
      CANCEL_KEY,
      JSON.stringify({ startedAt: running.startedAt, requestedBy: this.ctx.email }),
      RUN_LOCK_TTL_SECONDS,
    );
    this.logger.log(`RedisCloud zone-ACL run started at ${running.startedAt} cancelled by ${this.ctx.email}`);
    return { message: 'Cancellation requested. It stops at the next zone boundary, never mid-request.' };
  }

  async status(): Promise<Status> {
    let databaseStatus: string | null = null;
    let databaseStatusError: string | null = null;
    try {
      databaseStatus = await this.provisioner.databaseStatus();
    } catch (error) {
      databaseStatusError = getErrorMessage(error);
    }
    const [running, lastRun] = await Promise.all([this.readRunning(), this.readLastRun()]);
    const cancelRequestedBy = running === null ? null : await this.readCancelRequest(running.startedAt);
    return {
      // Always true: an unconfigured instance fails to boot this module (see config-providers.ts).
      configured: true,
      subscriptionName: this.config.subscriptionName,
      databaseName: this.config.databaseName,
      databaseStatus,
      databaseStatusError,
      running,
      cancelRequestedBy,
      lastRun,
    };
  }

  async listZones(): Promise<ZoneList> {
    const [zones, ledger, lastRun] = await Promise.all([
      this.db.zone.findMany({
        where: { deletedAt: null },
        select: { id: true, name: true, uuidSuffix: true, _count: { select: { devices: true } } },
        orderBy: { name: 'asc' },
      }),
      this.ledger.listAll(),
      this.readLastRun(),
    ]);
    const ledgerByZone = new Map(ledger.map((row) => [row.zoneId, row]));
    const errorsByZone = new Map((lastRun?.result.errors ?? []).map((entry) => [entry.zoneId, entry.message]));
    return {
      zones: zones.map((zone) => {
        const row = ledgerByZone.get(zone.id);
        return {
          zoneId: zone.id,
          zoneName: zone.name,
          uuidSuffix: zone.uuidSuffix,
          deviceCount: zone._count.devices,
          ledgerState: row?.state ?? null,
          hasCredential: row !== undefined && row.wrappedPassword !== null && row.wrappedEncKey !== null,
          userId: row?.userId ?? null,
          roleId: row?.roleId ?? null,
          ruleId: row?.ruleId ?? null,
          ledgerUpdatedAt: row ? row.updatedAt.toISOString() : null,
          lastError: errorsByZone.get(zone.id) ?? null,
        };
      }),
    };
  }

  @Cron(CronExpression.EVERY_DAY_AT_MIDNIGHT)
  async scheduledReconcile(): Promise<void> {
    try {
      if (!(await this.redis.setIfAbsent(CRON_TICK_LOCK.key, '1', CRON_TICK_LOCK.ttlSeconds))) return;
      const token = randomUUID();
      if (!(await this.redis.setIfAbsent(RUN_LOCK_KEY, token, RUN_LOCK_TTL_SECONDS))) {
        this.logger.log('RedisCloud zone-ACL reconcile skipped: a run is already in progress');
        return;
      }
      // No actor (see ReconcileOptions.actor): this pass provisions/tears down only, no secret write.
      await this.execute(await this.beginRunOrRelease(token, 'scheduled', null, null), token);
    } catch (error) {
      this.logger.warn(`RedisCloud zone-ACL scheduled reconcile failed: ${getErrorMessage(error)}`);
    }
  }

  // `zoneId` is always real here: only the per-zone `provision` route calls this; the nightly
  // cron takes the all-zones path directly through `beginRunOrRelease` with a null zoneId.
  private async startManual(zoneId: string): Promise<Run> {
    const token = randomUUID();
    if (!(await this.redis.setIfAbsent(RUN_LOCK_KEY, token, RUN_LOCK_TTL_SECONDS))) {
      throw new ConflictException('A RedisCloud zone-ACL run is already in progress.');
    }
    const startedBy = this.ctx.email;
    const run = await this.beginRunOrRelease(token, 'manual', zoneId, startedBy);
    this.logger.log(`RedisCloud zone-ACL provision of zone ${zoneId} started by ${startedBy}`);
    // Only a manual run has an authenticated operator to attribute the zone-secret write to
    // (PLUGIN_REQUEST_CONTEXT is request-scoped and unresolved from the cron below).
    void this.execute(run, token, { userId: this.ctx.userId, email: this.ctx.email });
    return run;
  }

  private async beginRunOrRelease(
    token: string,
    trigger: RunTrigger,
    zoneId: string | null,
    startedBy: string | null,
  ): Promise<Run> {
    try {
      return await this.beginRun(trigger, zoneId, startedBy);
    } catch (error) {
      await this.redis.deleteIfValue(RUN_LOCK_KEY, token).catch(() => false);
      throw error;
    }
  }

  private async beginRun(trigger: RunTrigger, zoneId: string | null, startedBy: string | null): Promise<Run> {
    const run: Run = {
      trigger,
      zoneId,
      startedAt: new Date().toISOString(),
      startedBy,
      phase: 'provision',
      done: 0,
      total: 0,
    };
    await this.redis.set(RUN_STATE_KEY, JSON.stringify(run), RUN_LOCK_TTL_SECONDS);
    return run;
  }

  private async execute(run: Run, token: string, actor?: PluginSecretActor): Promise<void> {
    let result: ReconcileResult = {
      createdZoneIds: [],
      adoptedZoneIds: [],
      deactivatedZoneIds: [],
      ruleUpdatedZoneIds: [],
      mode: this.config.mode,
      errors: [],
      drift: [],
    };
    let failure: string | null = null;
    let lockLost = false;
    const controller = new AbortController();
    const heartbeat = setInterval(() => {
      void this.heartbeat(token).then((held) => {
        if (held) return;
        lockLost = true;
        controller.abort(new Error('RedisCloud zone-ACL run lost its lock'));
      });
    }, RUN_HEARTBEAT_INTERVAL_MS);
    const cancelWatch = setInterval(() => {
      void this.readCancelRequest(run.startedAt).then((requestedBy) => {
        if (requestedBy !== null) {
          controller.abort(new Error(`RedisCloud zone-ACL run cancelled by ${requestedBy}`));
        }
      });
    }, CANCEL_POLL_INTERVAL_MS);
    try {
      result = await this.reconciler.reconcile({
        zoneId: run.zoneId ?? undefined,
        signal: controller.signal,
        actor,
        onProgress: async (progress) => {
          try {
            await this.redis.set(RUN_STATE_KEY, JSON.stringify({ ...run, ...progress }), RUN_LOCK_TTL_SECONDS);
          } catch (error) {
            this.logger.warn(`RedisCloud zone-ACL progress update failed: ${getErrorMessage(error)}`);
          }
        },
      });
    } catch (error) {
      failure = getErrorMessage(error);
      if (error instanceof ReconcileStoppedError) {
        result = error.partial;
      }
    } finally {
      clearInterval(heartbeat);
      clearInterval(cancelWatch);
    }

    try {
      await this.recordRun({ ...run, finishedAt: new Date().toISOString(), failure, result }, !lockLost);
    } catch (error) {
      this.logger.warn(`RedisCloud zone-ACL run record failed: ${getErrorMessage(error)}`);
    } finally {
      await this.redis.deleteIfValue(RUN_LOCK_KEY, token).catch(() => false);
    }
  }

  private async heartbeat(token: string): Promise<boolean> {
    try {
      const held = await this.redis.extendIfValue(RUN_LOCK_KEY, token, RUN_LOCK_TTL_SECONDS);
      if (held) {
        await this.redis.expire(RUN_STATE_KEY, RUN_LOCK_TTL_SECONDS);
      } else {
        this.logger.warn('RedisCloud zone-ACL run lost its lock; stopping at the next zone');
      }
      return held;
    } catch (error) {
      this.logger.warn(`RedisCloud zone-ACL run heartbeat failed: ${getErrorMessage(error)}`);
      return true;
    }
  }

  private async recordRun(lastRun: LastRun, ownsRunState: boolean): Promise<void> {
    const { result } = lastRun;
    await this.redis.set(LAST_RUN_KEY, JSON.stringify(lastRun), LAST_RUN_TTL_SECONDS);
    if (ownsRunState) {
      await this.redis.del(RUN_STATE_KEY);
      await this.redis.del(CANCEL_KEY);
    }

    this.logger.log(
      `RedisCloud zone-ACL ${lastRun.trigger} run (${result.mode})${lastRun.zoneId ? ` for zone ${lastRun.zoneId}` : ''}: created=${result.createdZoneIds.length} adopted=${result.adoptedZoneIds.length} deactivated=${result.deactivatedZoneIds.length} rulesUpdated=${result.ruleUpdatedZoneIds.length} errors=${result.errors.length} drift=${result.drift.length}`,
    );
    for (const { zoneId, message } of result.errors) {
      this.logger.warn(`RedisCloud zone-ACL reconcile zone ${zoneId}: ${message}`);
    }
    for (const { zoneId, kind } of result.drift) {
      this.logger.warn(`RedisCloud zone-ACL drift zone ${zoneId}: ${kind}`);
    }
    if (lastRun.failure !== null) {
      this.logger.warn(`RedisCloud zone-ACL run stopped: ${lastRun.failure}`);
    }
  }

  private async readRunning(): Promise<Run | null> {
    return this.readJson(RUN_STATE_KEY, RunSchema);
  }

  private async readCancelRequest(startedAt: string): Promise<string | null> {
    try {
      const request = await this.readJson(CANCEL_KEY, CancelRequestSchema);
      return request?.startedAt === startedAt ? request.requestedBy : null;
    } catch (error) {
      this.logger.warn(`RedisCloud zone-ACL cancel check failed: ${getErrorMessage(error)}`);
      return null;
    }
  }

  private readLastRun(): Promise<LastRun | null> {
    return this.readJson(LAST_RUN_KEY, LastRunSchema);
  }

  private async readJson<T>(key: string, schema: z.ZodType<T, z.ZodTypeDef, unknown>): Promise<T | null> {
    const raw = await this.redis.get(key);
    if (raw === null) return null;
    const parsed = schema.safeParse(parseJson(raw));
    if (!parsed.success) {
      this.logger.warn(`Ignoring malformed ${key}: ${parsed.error.message.slice(0, 300)}`);
      return null;
    }
    return parsed.data;
  }
}
