import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import { type Aad } from '@repo/crypto';
import { validateCoreSagaPayload } from '@repo/hub-zctrl-protocol';
import { type QueueJobsSource, getBullMqTelemetry, getTelemetryMeter, registerQueueJobsGauge } from '@repo/telemetry';
import { type JobsOptions, type JobType, Job, Queue } from 'bullmq';
import { Buffer } from 'node:buffer';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { ZoneNotEnrolledError } from 'src/common/errors/zone-not-enrolled.error';
import { type RedisTransportConnectionConfig, REDIS_CONFIG } from 'src/common/redis';
import { type EnvelopeJson, SealedEnvelopeService } from 'src/crypto/sealed-envelope.service';
import { isSealedEnvelope } from 'src/crypto/sealed-envelope.types';
import { LoggerService } from 'src/logger/logger.service';
import { COLLECTION_QUEUE_NAME, LIFECYCLE_QUEUE_NAME } from '../constants/queue.constants';
import { JobLogWriterService } from '../job-logs/job-log-writer.service';
import { type SagaJobData, type ZctrlSagaName, JOB_NAME } from './zctrl-queue.types';

export type LifecycleJobData = SagaJobData | EnvelopeJson;

const ZONE_QUEUE_LABEL = 'zone:';

// Every state before completed/failed, including the delayed retries of a saga waiting on the device lock.
const LIVE_JOB_STATES: JobType[] = ['active', 'waiting', 'paused', 'delayed', 'prioritized', 'waiting-children'];

// Must match the zone controller's LOCKLESS_SAGAS: every other device saga holds the zone controller's per-device lock while it runs.
export const LOCKLESS_SAGAS: ReadonlySet<string> = new Set([
  'agent_revoke',
  'device_health_check',
  'heartbeat',
  'power_status',
  'inventory_collection',
  'secret_reveal',
]);

// The hub and the zone controllers both name device saga jobs `<deviceId>-<sagaName>-<planId>`; coalesced jobs use other ids and are lockless.
export function liveDeviceLockSaga(liveJobIds: readonly string[], deviceId: string): string | null {
  const prefix = `${deviceId}-`;
  for (const jobId of liveJobIds) {
    if (!jobId.startsWith(prefix)) continue;
    const sagaName = jobId.slice(prefix.length).split('-', 1)[0];
    if (sagaName && !LOCKLESS_SAGAS.has(sagaName)) return sagaName;
  }
  return null;
}

export type EnqueueSagaJobOptions = Pick<JobsOptions, 'removeOnComplete' | 'removeOnFail'> & {
  coalesceKey?: string;
  idempotent?: boolean;
};

@Injectable()
export class ZctrlQueueService implements OnModuleDestroy {
  private readonly queues = new Map<string, Queue<LifecycleJobData>>();
  private readonly collectionQueues = new Map<string, Queue>();

  private readonly trackedQueueJobsSources = new Map<
    string,
    { source: QueueJobsSource; onReadError: (error: unknown) => void }
  >();
  private zoneQueueJobsStopped = false;

  // The hub's only brokkr.queue.jobs registration; the results inbox joins it through trackQueueJobsSource.
  private readonly queueJobs = registerQueueJobsGauge({
    meter: getTelemetryMeter('brokkr-hub'),
    description: 'BullMQ job counts by queue and state',
    sources: () => this.queueJobsSources(),
    onReadError: (queue, error) => {
      if (!queue.startsWith(ZONE_QUEUE_LABEL)) {
        this.trackedQueueJobsSources.get(queue)?.onReadError(error);
        return;
      }
      const zoneId = queue.slice(ZONE_QUEUE_LABEL.length);
      this.logger.debug(`queue.jobs gauge: failed to read counts for zone ${zoneId}: ${getErrorMessage(error)}`);
    },
  });

  constructor(
    @Inject(REDIS_CONFIG) private readonly redisConfig: RedisTransportConnectionConfig,
    private readonly sealedEnvelope: SealedEnvelopeService,
    @Logger(ZctrlQueueService.name) private readonly logger: LoggerService,
    private readonly jobLogWriter: JobLogWriterService,
  ) {}

  isZoneEnrolled(zoneId: string): Promise<boolean> {
    return this.sealedEnvelope.isZoneEnrolled(zoneId);
  }

  getLifecycleQueue(zonePrefix: string): Queue<LifecycleJobData> {
    const existing = this.queues.get(zonePrefix);
    if (existing) return existing;

    const queue = new Queue<LifecycleJobData>(LIFECYCLE_QUEUE_NAME, {
      prefix: zonePrefix,
      connection: { ...this.redisConfig },
      // Trace propagation rides job.opts.telemetry, never job.data (the zone controller's strict saga-payload validation only sees job.data.payload).
      telemetry: getBullMqTelemetry('brokkr-hub'),
    });

    this.queues.set(zonePrefix, queue);
    this.logger.log(`Created lifecycle queue for zone prefix: ${zonePrefix}`);
    return queue;
  }

  // The zone controller's collection queue (enrich → collection.run lands here). Read-only from the hub;
  // used by commissioning cancel to sweep abandoned enrich jobs the lifecycle sweep can't reach.
  getCollectionQueue(zonePrefix: string): Queue {
    const existing = this.collectionQueues.get(zonePrefix);
    if (existing) return existing;

    const queue = new Queue(COLLECTION_QUEUE_NAME, {
      prefix: zonePrefix,
      connection: { ...this.redisConfig },
    });

    this.collectionQueues.set(zonePrefix, queue);
    this.logger.log(`Created collection queue for zone prefix: ${zonePrefix}`);
    return queue;
  }

  // Read-only peek at a coalesce slot so a caller that records a row per enqueue can skip the row when the trigger would coalesce anyway.
  async hasActiveSagaJob(zoneId: string, bullmqJobId: string): Promise<boolean> {
    const existing = await this.getLifecycleQueue(zoneId).getJob(bullmqJobId);
    if (!existing) return false;
    return (await existing.getState()) === 'active';
  }

  // Ids only: the payloads are sealed, so the job id is the one readable link to the device.
  async findLiveDeviceLockSaga(zoneId: string, deviceId: string): Promise<string | null> {
    const liveJobIds = await this.getLifecycleQueue(zoneId).getRanges(LIVE_JOB_STATES, 0, -1);
    return liveDeviceLockSaga(liveJobIds, deviceId);
  }

  async enqueueSagaJob(
    zoneId: string,
    sagaName: ZctrlSagaName,
    planId: string,
    payload: Record<string, unknown>,
    deviceId: string,
    opts?: EnqueueSagaJobOptions,
  ): Promise<Job<LifecycleJobData>> {
    const { job } = await this.enqueueSagaJobOrCoalesce(zoneId, sagaName, planId, payload, deviceId, opts);
    return job;
  }

  // zoneId doubles as the BullMQ queue prefix (must match the zone controller's BROKKR_ZONE_ID); coalesceKey caps work at one waiting/active job per key, best-effort — a worker can activate the job between getState() and remove(), and the next tick recovers. `coalesced` is true whenever the existing job is returned instead of this planId being enqueued.
  async enqueueSagaJobOrCoalesce(
    zoneId: string,
    sagaName: ZctrlSagaName,
    planId: string,
    payload: Record<string, unknown>,
    deviceId: string,
    opts?: EnqueueSagaJobOptions,
  ): Promise<{ job: Job<LifecycleJobData>; coalesced: boolean }> {
    validateCoreSagaPayload(sagaName, payload);
    const queue = this.getLifecycleQueue(zoneId);

    const bullmqJobId = opts?.coalesceKey ?? `${deviceId}-${sagaName}-${planId}`;

    const existing = await queue.getJob(bullmqJobId);
    if (existing) {
      const state = await existing.getState();
      if (state === 'active') {
        // remove() throws on active, so no re-seal here; a stale-format job gets rejected by the zone controller, fails, and the next enqueue re-seals it.
        this.logger.log(`Skipping enqueue of ${sagaName} for ${deviceId}: job ${bullmqJobId} already active`, planId);
        return { job: existing, coalesced: true };
      }
      // Sealed is the only valid outbound format: re-seal a not-yet-started plaintext job (pre-cutover leftover) — the zone controller would reject it.
      if (opts?.idempotent && state !== 'failed') {
        const notStarted = state !== 'completed';
        const formatStale = notStarted && !isSealedEnvelope(existing.data);
        if (!formatStale) {
          this.logger.log(
            `Idempotent enqueue of ${sagaName} for ${deviceId}: returning existing ${state} job ${bullmqJobId}`,
            planId,
          );
          return { job: existing, coalesced: true };
        }
        this.logger.log(
          `Re-sealing stale-format ${sagaName} job ${bullmqJobId} for ${deviceId}: zone activation changed since enqueue`,
          planId,
        );
      }
    }

    const sagaData: SagaJobData = {
      plan_id: planId,
      saga_name: sagaName,
      payload,
      device_id: deviceId,
    };
    // Seal BEFORE removing the existing job: a fail-closed seal throw after remove() would delete the job with no replacement.
    const jobData = await this.resolveOutboundData(zoneId, sagaName, planId, sagaData);

    if (existing) {
      await existing.remove();
    }

    const job = await queue.add(JOB_NAME.SAGA_RUN, jobData, {
      jobId: bullmqJobId,
      attempts: 2,
      backoff: { type: 'exponential', delay: 2000 },
      removeOnComplete: opts?.removeOnComplete ?? { count: 1000 },
      removeOnFail: opts?.removeOnFail ?? { count: 5000 },
    });

    this.logger.log(`Enqueued ${sagaName} saga to ${zoneId}: planId=${planId}, deviceId=${deviceId}`, planId);
    await this.jobLogWriter.write(
      zoneId,
      planId,
      'info',
      `Enqueued saga ${sagaName} for device ${deviceId}`,
      'ZctrlQueueService',
      sagaName,
    );
    return { job, coalesced: false };
  }

  // Sealed transport is the ONLY hub to zone controller transport: unenrolled zones are refused and a dormant hub key throws rather than downgrading the zone's BMC creds to plaintext; the enroll-window race is retry-safe (the zone controller raises key-unknown, BullMQ retries).
  private async resolveOutboundData(
    zoneId: string,
    sagaName: ZctrlSagaName,
    planId: string,
    sagaData: SagaJobData,
  ): Promise<EnvelopeJson> {
    if (!(await this.sealedEnvelope.isZoneEnrolled(zoneId))) {
      this.logger.warn(
        `zone-crypto: refusing hub→zone controller dispatch (zone_not_enrolled) zone=${zoneId} saga=${sagaName}`,
        planId,
      );
      throw new ZoneNotEnrolledError(zoneId);
    }

    const aadFields: Aad = {
      aad_v: 1,
      zone_id: zoneId,
      queue_name: LIFECYCLE_QUEUE_NAME,
      direction: 'hub_to_bridge',
      job_id: planId,
      created_at: Date.now(),
    };
    const plaintext = Buffer.from(JSON.stringify(sagaData), 'utf8');
    const envelope = await this.sealedEnvelope.sealHubToZctrl(zoneId, plaintext, aadFields);
    this.logger.log(
      `zone-crypto: sealing hub→zone controller payload (encrypted creds) zone=${zoneId} saga=${sagaName}`,
      planId,
    );
    return envelope;
  }

  trackQueueJobsSource(label: string, source: QueueJobsSource, onReadError: (error: unknown) => void): void {
    // Zone queue labels are reserved: an overlapping source would observe the same series twice.
    if (label.startsWith(ZONE_QUEUE_LABEL)) {
      throw new Error(`queue.jobs source label is reserved for zone queues: ${label}`);
    }
    this.trackedQueueJobsSources.set(label, { source, onReadError });
  }

  untrackQueueJobsSource(label: string): void {
    this.trackedQueueJobsSources.delete(label);
    this.releaseQueueJobsIfIdle();
  }

  private *queueJobsSources(): Iterable<readonly [string, QueueJobsSource]> {
    if (!this.zoneQueueJobsStopped) {
      for (const [zoneId, queue] of this.queues) yield [`${ZONE_QUEUE_LABEL}${zoneId}`, queue];
    }
    for (const [label, { source }] of this.trackedQueueJobsSources) yield [label, source];
  }

  // The results consumer may shut down after this service, so its source keeps reporting until it untracks.
  private releaseQueueJobsIfIdle(): void {
    if (this.zoneQueueJobsStopped && this.trackedQueueJobsSources.size === 0) this.queueJobs.unregister();
  }

  async onModuleDestroy() {
    this.zoneQueueJobsStopped = true;
    this.releaseQueueJobsIfIdle();
    await Promise.all(
      [...this.queues.entries()].map(async ([prefix, queue]) => {
        await queue.close();
        this.logger.log(`Closed lifecycle queue for zone prefix: ${prefix}`);
      }),
    );
    this.queues.clear();
    await Promise.all(
      [...this.collectionQueues.entries()].map(async ([prefix, queue]) => {
        await queue.close();
        this.logger.log(`Closed collection queue for zone prefix: ${prefix}`);
      }),
    );
    this.collectionQueues.clear();
  }
}
