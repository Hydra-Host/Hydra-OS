import {
  type PluginEnabledIds,
  type PluginEventBus,
  type PluginZoneControllerSagaResult,
  parsePluginSagaName,
  PLUGIN_ENABLED_IDS,
  PLUGIN_EVENT_BUS,
} from '@hydrahost/plugin-sdk';
import {
  BadRequestException,
  forwardRef,
  Inject,
  Injectable,
  NotFoundException,
  NotImplementedException,
  OnApplicationBootstrap,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import {
  type Prisma,
  DeviceSecretActorType,
  DeviceSecretAuditEventType,
  DeviceTokenRevocationReason,
  JobStatus,
  JobType,
  ServerLifecycleStatus,
  ServerPowerStatus,
  isUniqueViolation,
} from '@repo/database';
import { powerWordToServerPowerStatus, statusSlugToServerLifecycle } from '@repo/device-domain';
import {
  agentSessionResultSchema,
  type JobResultEnvelope,
  jobResultEnvelopeSchema,
  teeConfigStepResultSchema,
} from '@repo/hub-zctrl-protocol';
import { DeviceTelemetrySync, LifecycleJobRecord, SYSTEM_JOB_SAGAS, TERMINAL_PHASES } from '@repo/lifecycle';
import { closeRedisClient } from '@repo/lifecycle/redis-connection';
import { getBullMqTelemetry, getTelemetryMeter } from '@repo/telemetry';
import { isLiveOsSlug, isRecord, isSagaPlanManifestRow, SAGA_PLAN_STEP_NAME } from '@repo/utils';
import { type Job, Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { type RedisTransportConnectionConfig, REDIS_CLIENT, REDIS_CONFIG } from 'src/common/redis';
import { SealedEnvelopeService } from 'src/crypto/sealed-envelope.service';
import { isSealedEnvelope, SealOpenError } from 'src/crypto/sealed-envelope.types';
import { DeviceSecretAuditService } from 'src/device-secret/device-secret-audit.service';
import { writeRevealStash } from 'src/device-secret/reveal-stash.crypto';
import { REVEAL_REQUESTED_ZONE_KEY } from 'src/device-secret/secret-reveal-limit.service';
import { DeviceTestRunsService } from 'src/device-test-runs/device-test-runs.service';
import { DeviceTokensService } from 'src/device-tokens/device-tokens.service';
import { type PowerChangeSource, withPowerChangeSource } from 'src/devices/device-status-effects/power-change-source';
import { withTransitionCause } from 'src/devices/device-status-effects/transition-cause';
import { DEVICE_HEALTH_RECORDED } from 'src/events/events.types';
import { RedisPubSubService } from 'src/events/redis-pubsub.service';
import { LifecycleInboundService } from 'src/lifecycle/inbound/lifecycle-inbound.service';
import { emitCommissionOutcome } from 'src/lifecycle/lifecycle-outcome-events';
import { LoggerService } from 'src/logger/logger.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { SanitizationReportService } from 'src/sanitization-reports/sanitization-report.service';
import { createDeviceLifecycleTransitionsCounter } from 'src/telemetry/domain-metrics';
import {
  type SettleCommissionJobExtras,
  settleCommissionJob,
  settleDispatchedJob,
} from 'src/utils/settle-commission-job';
import { ZoneCryptoConfig } from 'src/zone-crypto/zone-crypto.config';
import { zoneIdFromAadDeviceId } from 'src/zone-secret/zone-secret-aad';
import { z } from 'zod';
import { resultsWorkDataKey } from '../constants/queue.constants';
import { DeviceRecordPublisher } from '../device-record/device-record-publisher.service';
import { DiscoveryIngressService } from '../discovery/discovery-ingress.service';
import { discoveryCompleteDataSchema } from '../discovery/discovery.types';
import { type JobLogLevel, isJobLogSuppressed, JobLogWriterService } from '../job-logs/job-log-writer.service';
import { SCAN_SAGA_FAILED_MESSAGE, SCAN_STEP_FAILED_MESSAGE } from '../lifecycle/network-scan.messages';
import { ZctrlNetworkScanService } from '../lifecycle/network-scan.service';
import { QualifyOrchestrationService } from '../lifecycle/qualify-orchestration.service';
import { LiveAgentAlertService } from '../live-agent/live-agent-alert.service';
import { PluginZctrlResultRouter } from '../plugin-sagas/plugin-zctrl-result-router';
import { RenderRequestDispatcher } from '../render-request/render-request-dispatcher.service';
import { renderRequestSchema } from '../types/render-request.types';
import {
  describeMissingRow,
  describeResultCorrelationMode,
  type MissingRowOptions,
  resolveResultCorrelationMode,
} from './result-correlation';
import { initialResultsQueueSources, type ResultsQueueSource, SHARED_RESULTS_SOURCE } from './results-queue-sources';
import { ZctrlQueueService } from './zctrl-queue.service';
import {
  type JobCompletedData,
  deviceHealthDataSchema,
  GPU_VALIDATION_RESULT_STEP,
  isResultJobName,
  jobBlockedDetail,
  jobCompletedDataSchema,
  observedTeeState,
  offloadedResultBlobSchema,
  phoneHomeDataSchema,
  RESULT_JOB_NAME,
  sanitizationReportSchema,
  testRunStepResultSchema,
  WIPE_STEP_NAMES,
} from './zctrl-queue.types';

export type ProcessableJob = Pick<Job, 'id' | 'name' | 'data'>;

const SYSTEM_SAGA_NAMES: ReadonlySet<string> = new Set(Object.values(SYSTEM_JOB_SAGAS));

// the hub enqueues these with no Job or LifecycleJob row, so their job log is keyed by the authenticated sending zone
const ZONE_KEYED_JOB_LOG_SAGAS: ReadonlySet<string> = new Set(['agent_revoke']);

// wire saga_name, not JobType — the five actor sagas are listed by hand (the hub keeps no saga↔jobType map for them); the system half comes from the SYSTEM_JOB_SAGAS catalog
const LIFECYCLE_ENGINE_SAGAS: ReadonlySet<string> = new Set([
  'provision',
  'deprovision',
  'reboot',
  'power_on',
  'power_off',
  ...SYSTEM_SAGA_NAMES,
]);

// Qualified and awaiting Acknowledge (role stays null until then); a late FAILED must never walk it back.
const QUALIFIED_AWAITING_ACK = {
  lifecycleStatus: ServerLifecycleStatus.INVENTORY,
  device: { role: null },
} as const satisfies Prisma.ServerWhereInput;

const HANDLER_SOFT_FAIL: unique symbol = Symbol('zctrl-results:handler-soft-fail');

// plan↔device correlation gate: `proceed` runs the mutation; `skip` leaves it alone (no Job / check couldn't
// run); `reject` is a forged/misrouted result → refuse AND surface outcome=error (caller returns HANDLER_SOFT_FAIL).
type PlanDeviceGate = 'proceed' | 'skip' | 'reject';

@Injectable()
export class ZctrlResultsConsumer implements OnApplicationBootstrap, OnModuleDestroy {
  // Each source's Queue is a count-only handle for the queue its worker consumes: Worker
  // exposes no job-count reads, so the gauge needs its own Queue.
  private readonly sources = new Map<string, { worker: Worker; counts: Queue }>();

  // every source's Queue and Worker main connection use this one instance; each Worker still opens its own blocking socket
  private sharedConnection: Redis | null = null;

  private readonly resultsProcessed = getTelemetryMeter('brokkr-hub').createCounter('brokkr.bridge_results.processed', {
    description: 'Zone controller results consumed from results:inbox, by result kind and outcome',
  });
  private readonly sagasCompleted = getTelemetryMeter('brokkr-hub').createCounter('brokkr.saga.completed', {
    description: 'Saga completions reported by zone controllers, by saga name and status',
  });
  private readonly lifecycleTransitions = createDeviceLifecycleTransitionsCounter();
  private readonly sagaDurationSeconds = getTelemetryMeter('brokkr-hub').createHistogram(
    'brokkr.saga.duration_seconds',
    { description: 'Zone-controller-reported saga duration in seconds, by saga name and status' },
  );
  private readonly resultsRejected = getTelemetryMeter('brokkr-hub').createCounter('brokkr.bridge_results.rejected', {
    description: 'Zone controller results rejected by inbound trust gates, by reason',
  });
  private readonly correlationMode = resolveResultCorrelationMode();

  constructor(
    @Inject(REDIS_CONFIG) private readonly redisConfig: RedisTransportConnectionConfig,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly prisma: PrismaClient,
    private readonly zctrlQueue: ZctrlQueueService,
    private readonly discoveryIngress: DiscoveryIngressService,
    private readonly networkScanService: ZctrlNetworkScanService,
    private readonly deviceTestRunsService: DeviceTestRunsService,
    private readonly sanitizationReportService: SanitizationReportService,
    private readonly qualifyOrchestration: QualifyOrchestrationService,
    private readonly renderRequestDispatcher: RenderRequestDispatcher,
    private readonly deviceRecordPublisher: DeviceRecordPublisher,
    private readonly deviceTokensService: DeviceTokensService,
    private readonly redisPubSub: RedisPubSubService,
    @Inject(forwardRef(() => LifecycleInboundService))
    private readonly lifecycleInbound: LifecycleInboundService,
    private readonly sealedEnvelope: SealedEnvelopeService,
    private readonly zoneCryptoConfig: ZoneCryptoConfig,
    @Inject(forwardRef(() => DeviceSecretAuditService))
    private readonly deviceSecretAudit: DeviceSecretAuditService,
    @Logger(ZctrlResultsConsumer.name) private readonly logger: LoggerService,
    private readonly jobLogWriter: JobLogWriterService,
    private readonly deviceTelemetrySync: DeviceTelemetrySync,
    @Optional()
    @Inject(PluginZctrlResultRouter)
    private readonly pluginResults: PluginZctrlResultRouter | null = null,
    @Optional()
    @Inject(PLUGIN_ENABLED_IDS)
    private readonly enabledPluginIds: PluginEnabledIds | null = null,
    @Optional()
    @Inject(PLUGIN_EVENT_BUS)
    private readonly eventBus: PluginEventBus | null = null,
    @Optional()
    @Inject(LiveAgentAlertService)
    private readonly liveAgentAlerts: LiveAgentAlertService | null = null,
  ) {
    // Pre-register the alerted-on series at zero: increase()/rate() can't see a series' birth, so
    // without this the first FAILED transition after a hub restart never fires the saga-failures alert.
    this.lifecycleTransitions.add(0, { to_status: ServerLifecycleStatus.FAILED, source: 'saga_result' });
    this.lifecycleTransitions.add(0, { to_status: ServerLifecycleStatus.FAILED, source: 'saga_completed' });
    const correlation = describeResultCorrelationMode();
    this.logger.log(correlation.info);
    if (correlation.warning !== null) this.logger.warn(correlation.warning);
  }

  // Bootstrap, not module init: plugin result handlers subscribe in their onModuleInit, and a result drained before
  // that would find no handler and be dropped.
  onApplicationBootstrap() {
    for (const source of initialResultsQueueSources()) this.attachSource(source);

    this.logger.log(
      `Zone controller results consumer started (prefix=${SHARED_RESULTS_SOURCE.prefix}, redis=${this.redisConfig.host}:${this.redisConfig.port})`,
    );
  }

  async onModuleDestroy() {
    for (const label of [...this.sources.keys()]) {
      try {
        await this.detachSource(label);
      } catch (error) {
        this.logger.error(`Failed to close results source ${label}: ${getErrorMessage(error)}`);
      }
    }
    const connection = this.sharedConnection;
    this.sharedConnection = null;
    if (connection) await closeRedisClient(connection);
  }

  private resultsConnection(): Redis {
    if (this.sharedConnection) return this.sharedConnection;
    const connection = new Redis({ ...this.redisConfig, lazyConnect: true });
    connection.on('error', (error) => {
      this.logger.error(`Results queue redis connection error: ${getErrorMessage(error)}`);
    });
    this.sharedConnection = connection;
    return connection;
  }

  attachSource(source: ResultsQueueSource): void {
    if (this.sources.has(source.label)) throw new Error(`results source already attached: ${source.label}`);

    const connection = this.resultsConnection();
    const worker = new Worker(source.queueName, async (job: Job) => this.processZoneResult(job, source), {
      prefix: source.prefix,
      connection,
      concurrency: 20,
      telemetry: getBullMqTelemetry('brokkr-hub'),
    });

    worker.on('failed', (job, error) => {
      this.logger.error(`Results job failed: ${job?.id}: ${error.message}`);
    });

    const counts = new Queue(source.queueName, {
      prefix: source.prefix,
      connection,
    });
    this.sources.set(source.label, { worker, counts });
    this.zctrlQueue.trackQueueJobsSource(source.label, counts, (error) => {
      this.logger.debug(`queue.jobs gauge: failed to read results inbox counts: ${getErrorMessage(error)}`);
    });
  }

  async detachSource(label: string): Promise<void> {
    this.zctrlQueue.untrackQueueJobsSource(label);
    const attached = this.sources.get(label);
    if (!attached) return;
    this.sources.delete(label);
    const closed = await Promise.allSettled([attached.counts.close(), attached.worker.close()]);
    for (const result of closed) if (result.status === 'rejected') throw result.reason;
  }

  protected processResult(job: ProcessableJob) {
    return this.processZoneResult(job, SHARED_RESULTS_SOURCE);
  }

  async processZoneResult(job: ProcessableJob, source: Pick<ResultsQueueSource, 'zoneId' | 'queueName'>) {
    let resolved: ProcessableJob;
    try {
      const inbound = await this.resolveInboundData(job, source.queueName);
      if (source.zoneId !== null && source.zoneId !== inbound.zoneId) {
        throw new ZoneCorrelationError(
          `queue_zone_mismatch: queue=${source.zoneId}, sender=${inbound.zoneId}, name=${job.name}`,
        );
      }
      resolved = await this.hydrateResultRef(inbound.resolved, source.queueName);
    } catch (error) {
      const reason = inboundRejectionReason(error);
      if (reason !== null) this.resultsRejected.add(1, { reason });
      // Inbound rejections (envelope open, zone correlation) land in the error rate too — the name
      // survives sealing, so the kind label matches what a successful resolve would have recorded.
      this.resultsProcessed.add(1, { kind: job.name, outcome: 'error' });
      // Permanent trust-gate rejections can never succeed on replay — ack them instead of poisoning the shared
      // inbox into a retry loop. SealOpen/SealKeyUnknown stay retryable (key can recover) via the rethrow below.
      const isPermanent =
        reason === 'plaintext_after_activation' || reason === 'zone_correlation' || reason === 'malformed_plaintext';
      if (!isPermanent) throw error;
      return;
    }
    this.logger.log(`Processing result: name=${resolved.name} id=${resolved.id}`);
    let softFailed = false;
    try {
      softFailed = (await this.dispatchResult(resolved)) === HANDLER_SOFT_FAIL;
    } catch (error) {
      this.resultsProcessed.add(1, { kind: resolved.name, outcome: 'error' });
      throw error;
    }
    this.resultsProcessed.add(1, { kind: resolved.name, outcome: softFailed ? 'error' : 'ok' });
    await this.deleteConsumedResultRef(resolved);
  }

  private async dispatchResult(resolved: ProcessableJob) {
    if (!isResultJobName(resolved.name)) {
      this.logger.warn(`Unknown result job type: ${resolved.name}`);
      return;
    }
    switch (resolved.name) {
      case RESULT_JOB_NAME.JOB_RESULT:
        return this.handleStepResult(resolved);
      case RESULT_JOB_NAME.JOB_COMPLETED:
        return this.handleJobCompleted(resolved);
      case RESULT_JOB_NAME.DISCOVERY_COMPLETE:
        return this.handleDiscoveryComplete(resolved);
      case RESULT_JOB_NAME.DEVICE_HEALTH:
        return this.handleDeviceHealth(resolved);
      case RESULT_JOB_NAME.DEVICE_PHONE_HOME:
        return this.handleHydraOsLivePhoneHome(resolved);
      case RESULT_JOB_NAME.RENDER_REQUEST:
        return this.handleRenderRequest(resolved);
      case RESULT_JOB_NAME.SECRET_REVEALED:
        return this.handleSecretRevealed(resolved);
      case RESULT_JOB_NAME.AGENT_SESSION:
        return this.handleAgentSession(resolved);
      default: {
        const exhaustive: never = resolved.name;
        this.logger.warn(`Unknown result job type: ${String(exhaustive)}`);
      }
    }
  }

  private async resolveInboundData(
    job: ProcessableJob,
    queueName: string,
  ): Promise<{ resolved: ProcessableJob; zoneId: string }> {
    if (isSealedEnvelope(job.data)) {
      const { plaintext, zoneId: senderZoneId } = await this.sealedEnvelope.openZctrlToHub(job.data, { queueName });
      const opened: unknown = JSON.parse(plaintext.toString('utf8'));
      // Tenant isolation (C11 companion): a body carrying a zone MUST name the authenticated sender, else an enrolled zone could drive another zone's devices; zoneless bodies are left to their handler.
      const bodyZone = zonePrefixOf(opened);
      if (bodyZone !== undefined && bodyZone !== senderZoneId) {
        this.logger.error(
          `zone-crypto: sealed zone controller→hub body zone mismatch (authenticated sender=${senderZoneId}, body=${bodyZone}) job=${job.name}; rejecting`,
        );
        throw new ZoneCorrelationError(
          `body_zone_mismatch: sender=${senderZoneId}, body=${bodyZone}, name=${job.name}`,
        );
      }
      this.logger.log(
        `zone-crypto: opened sealed zone controller→hub result (encrypted creds received) zone=${senderZoneId} job=${job.name}`,
      );
      return { resolved: { id: job.id, name: job.name, data: opened }, zoneId: senderZoneId };
    }

    // Plaintext results MUST carry their zone; fail CLOSED on a missing one — a forger could omit it to dodge the activation gate.
    const zoneId = zonePrefixOf(job.data);
    if (zoneId === undefined) {
      this.logger.error(`zone-crypto: PLAINTEXT zone controller→hub result rejected (missing_zone) job=${job.name}`);
      throw new PlaintextAfterActivationError(`missing_zone: name=${job.name}`);
    }
    if (await this.sealedEnvelope.isZoneEnrolled(zoneId)) {
      this.logger.error(
        `zone-crypto: PLAINTEXT zone controller→hub result rejected (plaintext_after_activation) zone=${zoneId} job=${job.name}`,
      );
      throw new PlaintextAfterActivationError(`plaintext_after_activation: zone=${zoneId}, name=${job.name}`);
    }

    return { resolved: job, zoneId };
  }

  // Splice an offloaded result (results:work:data:{ref}) back into a job.result body. Missing or
  // malformed blobs log and proceed without a result — a retry can't recover more than a logged drop.
  private async hydrateResultRef(job: ProcessableJob, queueName: string): Promise<ProcessableJob> {
    if (job.name !== RESULT_JOB_NAME.JOB_RESULT) return job;
    if (!isRecord(job.data)) return job;
    const ref = resultRefOf(job.data);
    if (ref === undefined || job.data.result != null) return job;
    const bodyZone = zonePrefixOf(job.data);
    if (bodyZone === undefined) {
      this.logger.error(`job.result carries result_ref ${ref} but no zone_prefix; processing without result`);
      return job;
    }

    const key = resultsWorkDataKey(bodyZone, ref);
    const raw = await this.redis.get(key);
    if (raw === null) {
      this.logger.error(`job.result offloaded payload missing at ${key}; processing without result`);
      return job;
    }

    let opened: unknown;
    try {
      opened = JSON.parse(raw);
    } catch {
      this.logger.error(`job.result offloaded payload at ${key} is not valid JSON; processing without result`);
      return job;
    }

    if (isSealedEnvelope(opened)) {
      const { plaintext, zoneId: senderZoneId } = await this.sealedEnvelope.openZctrlToHub(opened, { queueName });
      if (bodyZone !== senderZoneId) {
        throw new ZoneCorrelationError(
          `result_ref zone mismatch: sender=${senderZoneId}, body=${bodyZone}, ref=${ref}`,
        );
      }
      try {
        opened = JSON.parse(plaintext.toString('utf8'));
      } catch {
        this.logger.error(
          `job.result sealed result_ref at ${key} decrypted to invalid JSON; processing without result`,
        );
        return job;
      }
    } else if (await this.sealedEnvelope.isZoneEnrolled(bodyZone)) {
      throw new PlaintextAfterActivationError(`plaintext result_ref for enrolled zone ${bodyZone}, ref=${ref}`);
    }

    const blob = offloadedResultBlobSchema.safeParse(opened);
    if (!blob.success) {
      this.logger.error(`job.result offloaded payload at ${key} malformed: ${blob.error.message}`);
      return job;
    }

    return { id: job.id, name: job.name, data: { ...job.data, result: blob.data.result } };
  }

  // Once a job is acked nothing re-reads its offloaded payload, so drop the key immediately.
  // Best-effort: the zone controller side TTL is the backstop when this DEL fails.
  private async deleteConsumedResultRef(job: ProcessableJob): Promise<void> {
    if (job.name !== RESULT_JOB_NAME.JOB_RESULT) return;
    const ref = resultRefOf(job.data);
    const zone = zonePrefixOf(job.data);
    if (ref === undefined || zone === undefined) return;
    try {
      await this.redis.del(resultsWorkDataKey(zone, ref));
    } catch (error) {
      this.logger.warn(`Failed to delete consumed result_ref ${ref}: ${getErrorMessage(error)}`);
    }
  }

  private async handleRenderRequest(job: ProcessableJob) {
    const parsed = renderRequestSchema.safeParse(job.data);
    if (!parsed.success) {
      this.logger.error(`render.request: invalid payload (id=${job.id}): ${parsed.error.message}`);
      return;
    }
    const req = parsed.data;
    try {
      await this.renderRequestDispatcher.dispatch(req);
      this.logger.log(`render.request handled: domain=${req.domain} request=${req.request_id}`);
    } catch (error) {
      if (
        error instanceof NotImplementedException ||
        error instanceof BadRequestException ||
        error instanceof NotFoundException
      ) {
        this.logger.warn(
          `render.request unfulfillable (${error.constructor.name}): ${getErrorMessage(error)}`,
          req.request_id,
        );
        return;
      }
      this.logger.error(
        `render.request failed: ${getErrorMessage(error)} (request=${req.request_id})`,
        undefined,
        req.request_id,
      );
      throw error;
    }
  }

  private async handleSecretRevealed(job: ProcessableJob) {
    const parsed = secretRevealedSchema.safeParse(job.data);
    if (!parsed.success) {
      this.logger.error(`secret.revealed: invalid payload (id=${job.id}): ${parsed.error.message}`);
      return;
    }
    const { request_id, device_id, secret, zone_prefix } = parsed.data;
    const secretZoneId = zoneIdFromAadDeviceId(device_id);
    if (secretZoneId !== null) {
      return this.handleZoneSecretRevealed(parsed.data, secretZoneId);
    }
    // the request row names the zone the hub asked: only that zone's reply is stashed
    const requested = await this.prisma.deviceSecretAuditEvent.findFirst({
      where: { deviceId: device_id, requestId: request_id, event: DeviceSecretAuditEventType.REVEAL_REQUESTED },
      orderBy: { createdAt: 'desc' },
      select: { purpose: true, kind: true, version: true, payload: true },
    });
    const requestedZone = isRecord(requested?.payload) ? requested.payload[REVEAL_REQUESTED_ZONE_KEY] : undefined;
    if (!requested || zone_prefix === undefined || requestedZone !== zone_prefix) {
      this.resultsRejected.add(1, { reason: 'reveal_request_mismatch' });
      this.logger.error(
        `secret.revealed: refusing reply for request ${request_id} (device ${device_id}): sender zone ` +
          `${zone_prefix ?? 'missing'} was not asked for it`,
        undefined,
        request_id,
      );
      return HANDLER_SOFT_FAIL;
    }
    // Encrypted at rest with a hub-process-only key (AAD-bound to requestId) so a Redis-read attacker can't read the stash.
    const hubPriv = this.zoneCryptoConfig.privateKey;
    if (hubPriv === null) {
      this.logger.error(`Cannot stash reveal for ${request_id}: hub crypto dormant; dropping`);
      return;
    }
    await writeRevealStash(this.redis, hubPriv, device_id, request_id, secret);
    this.logger.log(`Secret reveal stashed (encrypted) for request ${request_id} (device ${device_id})`);

    // The stash is already durably written above, so the audit record must fail soft: a hiccup here can never drop the reply.
    try {
      await this.deviceSecretAudit.record({
        deviceId: device_id,
        event: DeviceSecretAuditEventType.REVEAL_DELIVERED,
        purpose: requested.purpose,
        kind: requested.kind,
        version: requested.version,
        requestId: request_id,
        actor: { type: DeviceSecretActorType.BRIDGE, id: zone_prefix },
      });
    } catch (error) {
      this.logger.error(
        `Failed to record REVEAL_DELIVERED for request ${request_id} (device ${device_id}): ${getErrorMessage(error)}`,
        undefined,
        request_id,
      );
    }
  }

  private async handleZoneSecretRevealed(reply: z.infer<typeof secretRevealedSchema>, zoneId: string) {
    const { request_id, device_id, secret, zone_prefix } = reply;
    // Only an enrolled zone's own (hence sealed and sender-verified) reply may stash a zone secret.
    if (zone_prefix !== zoneId || !(await this.sealedEnvelope.isZoneEnrolled(zoneId))) {
      this.logger.error(
        `secret.revealed: dropping zone reply for request ${request_id}: zone_prefix=${zone_prefix ?? 'missing'} ` +
          `does not name an enrolled ${device_id}`,
      );
      return;
    }
    const hubPriv = this.zoneCryptoConfig.privateKey;
    if (hubPriv === null) {
      this.logger.error(`Cannot stash reveal for ${request_id}: hub crypto dormant; dropping`);
      return;
    }
    await writeRevealStash(this.redis, hubPriv, device_id, request_id, secret);
    this.logger.log(`Secret reveal stashed (encrypted) for request ${request_id} (zone ${zoneId})`);

    try {
      const requested = await this.prisma.deviceSecretAuditEvent.findFirst({
        where: { zoneId, requestId: request_id, event: DeviceSecretAuditEventType.REVEAL_REQUESTED },
        orderBy: { createdAt: 'desc' },
        select: { zoneSecretPurpose: true, kind: true, version: true },
      });
      await this.deviceSecretAudit.record({
        zoneId,
        event: DeviceSecretAuditEventType.REVEAL_DELIVERED,
        zoneSecretPurpose: requested?.zoneSecretPurpose ?? null,
        kind: requested?.kind ?? null,
        version: requested?.version ?? null,
        requestId: request_id,
        actor: { type: DeviceSecretActorType.BRIDGE, id: zoneId },
        ...(requested ? {} : { payload: { correlationMissing: true } }),
      });
    } catch (error) {
      this.logger.error(
        `Failed to record REVEAL_DELIVERED for request ${request_id} (zone ${zoneId}): ${getErrorMessage(error)}`,
        undefined,
        request_id,
      );
    }
  }

  private async handleDiscoveryComplete(job: ProcessableJob) {
    const parsed = discoveryCompleteDataSchema.safeParse(job.data);
    if (!parsed.success) {
      this.logger.error(`discovery.complete: invalid payload (id=${job.id}): ${parsed.error.message}`);
      return HANDLER_SOFT_FAIL;
    }
    const data = parsed.data;

    this.logger.log(
      `Discovery complete: zone=${data.zone_prefix} device=${data.device_id} fields=${data.fields.length}`,
    );

    await this.discoveryIngress.handleDiscoveryComplete(data);
  }

  private async handleStepResult(job: ProcessableJob) {
    const parsed = jobResultEnvelopeSchema.safeParse(job.data);
    if (!parsed.success) {
      this.logger.error(`job.result: invalid payload (id=${job.id}): ${parsed.error.message}`);
      return HANDLER_SOFT_FAIL;
    }
    const data = parsed.data;
    const observed = new Set<string>();

    if (data.device_id) {
      const owner = await this.prisma.device.findUnique({ where: { id: data.device_id }, select: { zoneId: true } });
      if (owner && owner.zoneId !== data.zone_prefix) {
        return this.refuseForeignDevice(RESULT_JOB_NAME.JOB_RESULT, data.device_id, owner.zoneId, data.zone_prefix);
      }
    }

    this.logger.log(
      `Step result: zone=${data.zone_prefix} job=${data.plan_id} step=${data.step_name} status=${data.status} event=${data.event_type}`,
      data.plan_id,
    );

    // the plan manifest is timeline data only: the engine stores it and no step side effect runs
    if (isSagaPlanManifestRow(data.step_name, data.status)) {
      if (!LIFECYCLE_ENGINE_SAGAS.has(data.action_type)) return;
      const gate = await this.assertPlanMatchesDevice(data.plan_id, data.device_id, {
        exemption: { resultKind: RESULT_JOB_NAME.JOB_RESULT, sagaName: data.action_type },
        observed,
      });
      if (gate !== 'proceed') return gate === 'reject' ? HANDLER_SOFT_FAIL : undefined;
      await this.lifecycleInbound.applyStepResult(data);
      return;
    }

    const plugin = parsePluginSagaName(data.action_type);
    if (plugin !== null) {
      return this.routePluginResult(data.action_type, {
        kind: 'step',
        planId: data.plan_id,
        zoneId: data.zone_prefix,
        saga: plugin.saga,
        stepName: data.step_name,
        status: data.status,
        eventType: data.event_type,
        attempt: data.attempt,
        result: data.result ?? null,
        error: data.error?.message ?? null,
        metadata: data.metadata ?? null,
      });
    }

    if (data.event_type === 'job_failed') {
      await this.writeJobLog(
        data.plan_id,
        data.device_id,
        'error',
        `Step ${data.step_name} failed (saga ${data.action_type}): ${data.error?.message ?? 'unknown'}`,
        data.action_type,
        data.zone_prefix,
      );
    } else {
      await this.writeJobLog(
        data.plan_id,
        data.device_id,
        'info',
        `Step ${data.step_name}: ${data.event_type === 'job_blocked' ? jobBlockedDetail(data.result) : data.status}`,
        data.action_type,
        data.zone_prefix,
      );
    }

    if (data.action_type === 'network_scan' && data.event_type === 'stage_changed' && data.status === 'running') {
      await this.networkScanService.storeScanProgress(data.plan_id, {
        runningAtMs: Date.now(),
        deadlineAtMs: data.deadline_at_ms ?? undefined,
        budgetMs: data.budget_ms ?? undefined,
      });
    }

    // C11 must gate the engine (it trusts validated input); applyStepResult returns false when no LifecycleJob exists, so the mutations below still run.
    let engineHandled = false;
    if (LIFECYCLE_ENGINE_SAGAS.has(data.action_type)) {
      const gate = await this.assertPlanMatchesDevice(data.plan_id, data.device_id, {
        exemption: { resultKind: RESULT_JOB_NAME.JOB_RESULT, sagaName: data.action_type },
        observed,
      });
      if (gate !== 'proceed') return gate === 'reject' ? HANDLER_SOFT_FAIL : undefined;
      engineHandled = await this.lifecycleInbound.applyStepResult(data);
    }

    if (data.event_type === 'job_blocked') return;

    if (data.event_type === 'job_failed') {
      this.logger.error(
        `Step failed: zone=${data.zone_prefix} job=${data.plan_id} saga=${data.action_type} step=${data.step_name} device=${data.device_id} status=${data.status} error=${data.error?.message ?? 'unknown'}`,
        undefined,
        data.plan_id,
      );

      if (data.action_type === 'network_scan') {
        await this.networkScanService.storeScanResult(
          data.plan_id,
          'failed',
          undefined,
          data.error?.message ?? SCAN_STEP_FAILED_MESSAGE,
        );
        return;
      }

      const lifecycleSagas = ['provision', 'deprovision', 'commission'];
      if (lifecycleSagas.includes(data.action_type)) {
        const gate = await this.assertPlanMatchesDevice(data.plan_id, data.device_id, {
          requireJobRow: true,
          observed,
        });
        if (gate === 'reject') return HANDLER_SOFT_FAIL;
        // A skip falls through so a failed wipe report is still persisted.
        if (gate === 'proceed') {
          if (data.step_name === SAGA_PLAN_STEP_NAME) {
            // Skip when the engine owns this job — it already set the FAILED status.
            if (!engineHandled) {
              this.logger.warn(
                `Marking device ${data.device_id} as failed due to ${data.action_type} step '${data.step_name}' failure`,
                data.plan_id,
              );
              await this.updateServerLifecycle(data.device_id, 'failed', data.plan_id, 'saga_result');
            }
            if (data.action_type === 'commission') {
              await this.settleCommissionAttempt(
                data.plan_id,
                JobStatus.Failed,
                { error: data.error?.message ?? 'Commission saga failed' },
                { terminal: true },
              );
            }
          } else {
            this.logger.log(
              `Step '${data.step_name}' failure for ${data.action_type} saga is non-terminal — device status unchanged pending the saga outcome`,
              data.plan_id,
            );
          }
        }
      } else {
        this.logger.log(
          `Step failure for non-lifecycle saga '${data.action_type}' — device status unchanged`,
          data.plan_id,
        );
      }
      await this.liveAgentAlerts?.onStepFailed(data);
    }

    if (data.action_type === 'network_scan' && data.status === 'complete' && data.result) {
      await this.networkScanService.storeScanResult(data.plan_id, 'complete', data.result ?? undefined);
    }

    const powerControlSagas = ['reboot', 'power_on', 'power_off', 'deprovision', 'commission', 'provision'];
    if (powerControlSagas.includes(data.action_type) && data.event_type === 'stage_changed') {
      const powerStatus = this.mapPowerStepToStatus(data.step_name, data.status, data.action_type);
      if (powerStatus) {
        const gate = await this.assertPlanMatchesDevice(data.plan_id, data.device_id, { observed });
        if (gate !== 'proceed') return gate === 'reject' ? HANDLER_SOFT_FAIL : undefined;
        await this.updateDevicePowerStatus(data.device_id, powerStatus, data.plan_id, 'bridge', {
          rejectTerminalPlan: true,
        });
      }
    }

    if (data.action_type === 'commission' && data.event_type === 'stage_changed') {
      const gate = await this.assertPlanMatchesDevice(data.plan_id, data.device_id, { observed });
      if (gate !== 'proceed') return gate === 'reject' ? HANDLER_SOFT_FAIL : undefined;
      await this.settleCommissionAttempt(
        data.plan_id,
        JobStatus.InProgress,
        data.status === 'complete' ? { lastCompletedStep: data.step_name } : {},
      );
    }

    if (
      data.action_type === SYSTEM_JOB_SAGAS[JobType.GpuValidation] &&
      data.step_name === GPU_VALIDATION_RESULT_STEP &&
      data.event_type === 'stage_changed' &&
      data.result
    ) {
      await this.handleTestRunResult(data);
    }

    // Persist wipe sanitization reports on success AND failure — the failed NIST 800-88 report is the most compliance-critical one and must not be dropped.
    const wipeReportTerminal = data.status === 'complete' || data.event_type === 'job_failed';
    if (
      (WIPE_STEP_NAMES as readonly string[]).includes(data.step_name) &&
      wipeReportTerminal &&
      data.device_id &&
      data.action_type &&
      data.result?.sanitization_report
    ) {
      // Correlate the plan to the device before persisting so a misrouted message can't
      // attribute a wipe report to the wrong device (parity with the other handlers here).
      const gate = await this.assertPlanMatchesDevice(data.plan_id, data.device_id, { observed });
      if (gate === 'reject') return HANDLER_SOFT_FAIL;
      if (gate === 'proceed') {
        const parsed = sanitizationReportSchema.safeParse(data.result.sanitization_report);
        if (parsed.success) {
          // Isolated: an unpersistable report must not abort sibling step-result work or poison the message into a retry loop.
          try {
            await this.sanitizationReportService.createFromStepResult(
              data.device_id,
              data.action_type,
              parsed.data,
              data.plan_id,
            );
          } catch (error) {
            this.logger.error(
              `Failed to persist sanitization report for device ${data.device_id}: ${getErrorMessage(error)}`,
              undefined,
              data.plan_id,
            );
          }
        } else {
          this.logger.warn(
            `Invalid sanitization report from device ${data.device_id}: ${parsed.error.message}`,
            data.plan_id,
          );
        }
      }
    }

    if (
      data.action_type === 'provision' &&
      data.event_type === 'stage_changed' &&
      data.step_name === 'deploy_os' &&
      data.status === 'complete'
    ) {
      const gate = await this.assertPlanMatchesDevice(data.plan_id, data.device_id, { observed });
      if (gate !== 'proceed') return gate === 'reject' ? HANDLER_SOFT_FAIL : undefined;
      // OS is now on disk → release the brokkr-discovery boot override so the post-deploy reboot boots
      // installed_os off disk instead of looping back into Hydra OS Live, then republish (rescue_os=null).
      await this.clearDeploymentRescueOs(data.device_id, data.plan_id);
      await this.republishDeviceRecord(data.device_id, data.plan_id, 'deploy_os complete');
    }

    if (
      data.action_type === 'provision' &&
      data.event_type === 'stage_changed' &&
      data.step_name === 'tee_config' &&
      data.status === 'complete' &&
      data.result
    ) {
      const outcome = await this.recordTeeConfigResult(data, observed);
      if (outcome === HANDLER_SOFT_FAIL) return outcome;
    }
  }

  private async handleJobCompleted(job: ProcessableJob) {
    const parsed = jobCompletedDataSchema.safeParse(job.data);
    if (!parsed.success) {
      this.logger.error(`job.completed: invalid payload (id=${job.id}): ${parsed.error.message}`);
      return HANDLER_SOFT_FAIL;
    }
    const data = parsed.data;
    // Count after handling settles: a transient failure rethrows for a BullMQ retry (avoid double-count
    // per attempt), and a trust-gate refusal soft-fails without recording — it was never a real completion.
    const result = await this.applyJobCompleted(data);
    if (result === HANDLER_SOFT_FAIL) return result;
    await this.writeJobLog(
      data.plan_id,
      data.device_id,
      data.status === 'complete' ? 'info' : 'error',
      `Saga ${data.saga_name} completed: ${data.status}`,
      data.saga_name,
      data.zone_prefix,
    );
    this.sagasCompleted.add(1, { saga_name: data.saga_name, status: data.status });
    if (typeof data.duration_seconds === 'number') {
      this.sagaDurationSeconds.record(data.duration_seconds, { saga_name: data.saga_name, status: data.status });
    }
  }

  private async applyJobCompleted(data: JobCompletedData) {
    this.logger.log(
      `Job completed: zone=${data.zone_prefix} job=${data.plan_id} saga=${data.saga_name} status=${data.status}`,
      data.plan_id,
    );

    if (data.saga_name === 'network_scan') {
      if (data.status === 'complete') {
        this.logger.log(`Network scan saga complete: planId=${data.plan_id}`, data.plan_id);
      } else {
        await this.networkScanService.storeScanResult(
          data.plan_id,
          'failed',
          undefined,
          data.error?.message ?? SCAN_SAGA_FAILED_MESSAGE,
        );
      }
      return;
    }

    if (data.saga_name === 'agent_revoke') return;

    const plugin = parsePluginSagaName(data.saga_name);
    if (plugin !== null) {
      return this.routePluginResult(data.saga_name, {
        kind: 'completed',
        planId: data.plan_id,
        zoneId: data.zone_prefix,
        saga: plugin.saga,
        status: data.status,
        durationSeconds: data.duration_seconds ?? null,
        error: data.error?.message ?? null,
        metadata: data.metadata ?? null,
      });
    }

    const owner = await this.prisma.device.findUnique({
      where: { id: data.device_id },
      select: { id: true, zoneId: true, deletedAt: true },
    });
    if (owner && owner.zoneId !== data.zone_prefix) {
      return this.refuseForeignDevice(RESULT_JOB_NAME.JOB_COMPLETED, data.device_id, owner.zoneId, data.zone_prefix);
    }
    const device = owner && !owner.deletedAt ? owner : null;
    if (!device && !SYSTEM_SAGA_NAMES.has(data.saga_name)) {
      if (data.saga_name === 'power_status' && data.device_id === data.plan_id) {
        this.logger.debug(
          `BMC credential check finished (plan=${data.plan_id}, status=${data.status}); it runs before a device exists`,
          data.plan_id,
        );
        return;
      }
      this.logger.warn(
        `No live Device matches id ${data.device_id} for ${data.saga_name} saga (plan=${data.plan_id}); dropping job.completed`,
        data.plan_id,
      );
      return;
    }

    // C11: reject messages whose plan_id is bound to a different device (spoofed device_id).
    const gate = await this.assertPlanMatchesDevice(data.plan_id, data.device_id, {
      exemption: { resultKind: RESULT_JOB_NAME.JOB_COMPLETED, sagaName: data.saga_name },
      exemptZone: device ? { deviceZoneId: device.zoneId, senderZone: data.zone_prefix } : undefined,
    });
    if (gate !== 'proceed') return gate === 'reject' ? HANDLER_SOFT_FAIL : undefined;

    if (data.saga_name === 'reboot' || data.saga_name === 'provision') await this.settleDispatchedAttempt(data);

    const engineHandled = LIFECYCLE_ENGINE_SAGAS.has(data.saga_name)
      ? await this.lifecycleInbound.applyJobCompleted(data)
      : false;

    // system sagas write no device status, so the lifecycle row can settle after the device is gone
    if (!device) {
      const message = `No live Device matches id ${data.device_id} for ${data.saga_name} saga (plan=${data.plan_id}); settled only the lifecycle job`;
      // a discovery saga's device slot carries the plan id (or the zone id), so no device is the design, not a loss
      if (data.device_id === data.plan_id || data.device_id === data.zone_prefix)
        this.logger.debug(message, data.plan_id);
      else this.logger.warn(message, data.plan_id);
      return;
    }

    switch (data.saga_name) {
      case 'provision':
        if (data.status === 'complete') {
          const server = await this.prisma.server.findUnique({
            where: { deviceId: data.device_id },
            select: { lifecycleStatus: true },
          });
          if (server?.lifecycleStatus === ServerLifecycleStatus.FAILED) {
            await this.updateServerLifecycle(data.device_id, 'provisioning', data.plan_id, 'saga_completed');
          }
          let awaitingPhoneHome = true;
          if (await this.qualifyOrchestration.isQualifyDevice(device.id)) {
            awaitingPhoneHome = await this.qualifyOrchestration.setPhoneHomeRunning(device.id, data.plan_id);
          }
          this.logger.log(
            awaitingPhoneHome
              ? `Provision saga complete for device ${data.device_id} — awaiting phone-home`
              : `Provision saga complete for device ${data.device_id} — phone_home step already recorded; the wait stays closed`,
            data.plan_id,
          );
        } else {
          if (!engineHandled)
            await this.updateServerLifecycle(data.device_id, 'failed', data.plan_id, 'saga_completed');
          await this.qualifyOrchestration.handleQualifyFailure(device.id, 'Provision saga failed');
        }
        break;

      case 'deprovision':
        if (data.status === 'complete') {
          await this.revokeHydraOsLiveAfterDeprovision(data.device_id, data.plan_id);
          if (await this.qualifyOrchestration.isQualifyDevice(device.id)) {
            await this.qualifyOrchestration.handleQualifyDeprovisionComplete(device.id, data.plan_id);
          } else if (!engineHandled) {
            await this.updateServerLifecycle(data.device_id, 'inventory', data.plan_id, 'saga_completed');
          } else {
            const server = await this.prisma.server.findUnique({
              where: { deviceId: data.device_id },
              select: { lifecycleStatus: true },
            });
            if (server?.lifecycleStatus === ServerLifecycleStatus.FAILED) {
              await this.updateServerLifecycle(data.device_id, 'inventory', data.plan_id, 'saga_completed');
            }
          }
        } else {
          await this.revokeHydraOsLiveAfterDeprovision(data.device_id, data.plan_id);
          if (!engineHandled)
            await this.updateServerLifecycle(data.device_id, 'failed', data.plan_id, 'saga_completed');
          await this.qualifyOrchestration.handleQualifyFailure(device.id, 'Deprovision saga failed');
        }
        break;

      case 'commission':
        if (data.status === 'complete') {
          this.logger.log(
            `Commission saga complete for device ${data.device_id} — discovery will trigger qualify`,
            data.plan_id,
          );
          await this.settleCommissionAttempt(data.plan_id, JobStatus.Completed, {}, { terminal: true });
        } else {
          await this.settleCommissionAttempt(
            data.plan_id,
            JobStatus.Failed,
            { error: data.error?.message ?? 'Commission saga failed' },
            { terminal: true },
          );
          // Skip when qualify has already advanced this device; conditional updateMany avoids the read-then-write TOCTOU.
          const ADVANCED_STATUSES: ServerLifecycleStatus[] = [
            ServerLifecycleStatus.PROVISIONING,
            ServerLifecycleStatus.PROVISIONED,
            ServerLifecycleStatus.INVENTORY,
            ServerLifecycleStatus.DEPROVISIONING,
            ServerLifecycleStatus.FAILED,
          ];
          const { count } = await withTransitionCause({ jobId: data.plan_id }, () =>
            this.prisma.server.updateMany({
              where: {
                deviceId: device.id,
                lifecycleStatus: { notIn: ADVANCED_STATUSES },
              },
              data: { lifecycleStatus: ServerLifecycleStatus.FAILED },
            }),
          );
          if (count === 0) {
            const server = await this.prisma.server.findUnique({
              where: { deviceId: device.id },
              select: { lifecycleStatus: true },
            });
            if (server) {
              this.logger.log(
                `Ignoring superseded commission failure for device ${data.device_id}: server already ` +
                  `${server.lifecycleStatus} (already failed, or a later retry's qualify has advanced)`,
                data.plan_id,
              );
            } else {
              await this.updateServerLifecycle(data.device_id, 'failed', data.plan_id, 'saga_completed');
              await this.qualifyOrchestration.handleQualifyFailure(device.id, 'Commission saga failed');
            }
          } else {
            // count === 1 (deviceId is unique): a genuine transition into FAILED.
            this.lifecycleTransitions.add(1, {
              to_status: ServerLifecycleStatus.FAILED,
              source: 'saga_completed',
            });
            await this.prisma.device.update({
              where: { id: device.id, deletedAt: null },
              data: { lastJobId: data.plan_id },
            });
            await this.republishDeviceRecord(device.id, data.plan_id, 'commission failed');
            await this.qualifyOrchestration.handleQualifyFailure(device.id, 'Commission saga failed');
          }
        }
        break;

      case 'reboot':
        if (data.status === 'complete') {
          this.logger.log(`Reboot saga complete for device ${data.device_id}`, data.plan_id);
          await this.settleLiveOsRescuePowerStatus(data.device_id, data.plan_id);
        } else if (!engineHandled) {
          await this.clearDevicePowerStatus(data.device_id, data.plan_id);
        }
        break;

      case 'power_on':
        if (data.status === 'complete') {
          if (!engineHandled) await this.updateDevicePowerStatus(data.device_id, 'Running', data.plan_id);
        } else if (!engineHandled) {
          await this.clearDevicePowerStatus(data.device_id, data.plan_id);
        }
        break;

      case 'power_off':
        if (data.status === 'complete') {
          if (!engineHandled) await this.updateDevicePowerStatus(data.device_id, 'Powered Off', data.plan_id);
        } else if (!engineHandled) {
          await this.clearDevicePowerStatus(data.device_id, data.plan_id);
        }
        break;

      case 'power_status':
        if (data.status === 'complete') {
          this.logger.log(`Power status check complete for device ${data.device_id}`, data.plan_id);
        } else {
          this.logger.warn(`Power status check failed for device ${data.device_id}`, data.plan_id);
        }
        break;
    }
  }

  private async clearDeploymentRescueOs(deviceId: string, planId: string): Promise<void> {
    const deployment = await this.prisma.deployment.findFirst({
      where: { server: { deviceId }, endDate: null },
      orderBy: { startDate: 'desc' },
      select: { id: true },
    });
    if (!deployment) {
      this.logger.warn(
        `deploy_os complete for device ${deviceId} found no active deployment; nothing to clear and the republish renders installed_os/rescue_os null, so the post-deploy boot falls back to the live OS`,
        planId,
      );
      return;
    }
    await this.prisma.deployment.update({
      where: { id: deployment.id },
      data: { rescueLayerId: null },
    });
  }

  // a renter rescue boots the live os without the agent token, so no phone-home moves the status off Starting
  private async settleLiveOsRescuePowerStatus(deviceId: string, planId: string): Promise<void> {
    try {
      if (await this.isSupersededLifecycleWrite(deviceId, planId)) {
        this.logger.warn(
          `Skipping stale rescue powerStatus settle for device ${deviceId}: plan ${planId} predates the device's ` +
            `last applied lifecycle job (replayed/out-of-order zone controller result)`,
          planId,
        );
        return;
      }
      const deployment = await this.prisma.deployment.findFirst({
        where: { server: { deviceId }, endDate: null },
        orderBy: { startDate: 'desc' },
        select: { rescueLayer: { select: { slug: true } } },
      });
      if (!isLiveOsSlug(deployment?.rescueLayer?.slug)) return;
      const { count } = await withPowerChangeSource('bridge', () =>
        this.prisma.server.updateMany({
          where: { deviceId, device: { deletedAt: null }, powerStatus: ServerPowerStatus.PoweringOn },
          data: { powerStatus: ServerPowerStatus.On },
        }),
      );
      if (count > 0) this.logger.log(`Device ${deviceId} powerStatus updated to Running (live OS rescue)`, planId);
    } catch (error) {
      this.logger.warn(`Failed to settle rescue power status of device ${deviceId}: ${getErrorMessage(error)}`, planId);
    }
  }

  private async republishDeviceRecord(deviceId: string, planId: string, opLabel: string): Promise<void> {
    await this.deviceRecordPublisher.republishBestEffort(this.logger, deviceId, opLabel, planId);
  }

  private async handleDeviceHealth(job: ProcessableJob) {
    const parsed = deviceHealthDataSchema.safeParse(job.data);
    if (!parsed.success) {
      this.logger.error(`device_health: invalid payload (id=${job.id}): ${parsed.error.message}`);
      return HANDLER_SOFT_FAIL;
    }
    const data = parsed.data;
    let rowWritten = false;

    try {
      const device = await this.prisma.device.findUnique({
        where: { id: data.device_id, deletedAt: null },
        select: {
          id: true,
          zoneId: true,
          supplierId: true,
          server: { select: { deployments: { where: { endDate: null }, select: { customerId: true }, take: 1 } } },
        },
      });

      if (!device) {
        this.logger.warn(`Device health result for unknown device ${data.device_id}`, data.job_id);
        return;
      }
      const activeDeployment = device.server?.deployments[0] ?? null;

      if (device.zoneId !== data.zone_prefix) {
        return this.refuseForeignDevice(RESULT_JOB_NAME.DEVICE_HEALTH, data.device_id, device.zoneId, data.zone_prefix);
      }

      // health checks have no job row by design; the protocol list exempts them
      const gate = await this.assertPlanMatchesDevice(data.job_id, data.device_id, {
        exemption: { resultKind: RESULT_JOB_NAME.DEVICE_HEALTH },
        exemptZone: { deviceZoneId: device.zoneId, senderZone: data.zone_prefix },
      });
      if (gate !== 'proceed') return gate === 'reject' ? HANDLER_SOFT_FAIL : undefined;

      let created: { id: string; testedAt: Date } | null;
      try {
        created = await this.prisma.deviceHealthCheck.create({
          data: {
            deviceId: device.id,
            jobId: data.job_id,
            primaryReachable: data.primary_reachable ?? null,
            bmcIcmpReachable: data.bmc_icmp_reachable ?? null,
            bmcIpmiReachable: data.bmc_ipmi_reachable ?? null,
            bmcRedfishReachable: data.bmc_redfish_reachable ?? null,
            bmcCredsValid: data.bmc_creds_valid ?? null,
            poweredOn: data.powered_on ?? null,
            brokkrLiveRunning: data.brokkr_live_running ?? null,
            pxeLinkClean: data.pxe_link_clean ?? null,
          },
        });
      } catch (error) {
        // a redelivery of a recorded run: no second row or event, but the idempotent power write still runs
        if (isUniqueViolation(error)) {
          this.logger.log(
            `Device health run already recorded for ${device.id}; applying power status only`,
            data.job_id,
          );
          created = null;
        } else {
          throw error;
        }
      }

      if (created) {
        rowWritten = true;
        try {
          await this.redisPubSub.publish({
            type: DEVICE_HEALTH_RECORDED,
            deviceId: device.id,
            organizationId: activeDeployment?.customerId ?? null,
            supplierId: device.supplierId,
            healthCheckId: created.id,
            testedAt: created.testedAt.toISOString(),
          });
        } catch (error) {
          this.logger.warn(`Failed to publish health event for ${device.id}: ${getErrorMessage(error)}`, data.job_id);
        }
      }

      if (data.powered_on != null) {
        const powerStatus = data.powered_on ? ServerPowerStatus.On : ServerPowerStatus.Off;
        // only writer of powerStatus for a device that never runs a power op; skip no-op writes, and
        // spell NULL out since `not` alone drops NULL rows and a Server row is born NULL.
        const { count } = await withPowerChangeSource('bridge', () =>
          this.prisma.server.updateMany({
            where: {
              deviceId: device.id,
              device: { deletedAt: null },
              OR: [{ powerStatus: { not: powerStatus } }, { powerStatus: null }],
            },
            data: { powerStatus },
          }),
        );
        if (count > 0) this.deviceTelemetrySync.markDirty([device.id]);
      }
    } catch (error) {
      this.logger.error(
        `Failed to store device health for ${data.device_id}: ${getErrorMessage(error)}`,
        undefined,
        data.job_id,
      );
      return HANDLER_SOFT_FAIL;
    }

    if (rowWritten) {
      this.logger.log(
        `Device health stored: device=${data.device_id} powered=${data.powered_on} bmc_creds=${data.bmc_creds_valid}`,
        data.job_id,
      );
    }
  }

  // Clears any transitional power state a saga left (else the next power command is rejected); never touch lifecycleStatus — only the deployed-OS HTTP phone-home may drive a device to "provisioned".
  private async handleHydraOsLivePhoneHome(job: ProcessableJob) {
    const parsed = phoneHomeDataSchema.safeParse(job.data);
    if (!parsed.success) {
      this.logger.error(`device.phone_home: invalid payload (id=${job.id}): ${parsed.error.message}`);
      return HANDLER_SOFT_FAIL;
    }
    const data = parsed.data;

    const device = await this.prisma.device.findUnique({
      where: { id: data.device_id, deletedAt: null },
      select: { id: true, zoneId: true },
    });
    if (!device) {
      this.logger.warn(`Hydra OS Live phone-home for unknown device ${data.device_id} (boot_id=${data.boot_id})`);
      return;
    }

    if (device.zoneId !== data.zone_prefix) {
      this.resultsRejected.add(1, { reason: 'device_zone_mismatch' });
      this.logger.error(
        `Hydra OS Live phone-home zone mismatch: device ${data.device_id} is in zone ${device.zoneId}, ` +
          `but message zone is ${data.zone_prefix}; refusing power-status mutation`,
      );
      return HANDLER_SOFT_FAIL;
    }

    this.logger.log(`Hydra OS Live phone-home: device=${data.device_id} boot_id=${data.boot_id}`);
    await this.updateDevicePowerStatus(data.device_id, 'Running', data.boot_id, 'phone_home');
  }

  private async handleAgentSession(job: ProcessableJob) {
    const parsed = agentSessionResultSchema.safeParse(job.data);
    if (!parsed.success) {
      this.logger.error(`agent.session: invalid payload (id=${job.id}): ${parsed.error.message}`);
      return HANDLER_SOFT_FAIL;
    }
    const data = parsed.data;
    if (this.liveAgentAlerts === null) return;
    const outcome = await this.liveAgentAlerts.recordSession(data);
    if (outcome === 'unknown_device') {
      this.logger.warn(`Agent session ${data.kind} for unknown device ${data.device_id}`);
      return;
    }
    if (outcome === 'zone_mismatch') {
      this.resultsRejected.add(1, { reason: 'device_zone_mismatch' });
      this.logger.error(
        `Agent session zone mismatch: device ${data.device_id} is not in message zone ${data.zone_prefix}; not recorded`,
      );
      return HANDLER_SOFT_FAIL;
    }
  }

  private async handleTestRunResult(data: JobResultEnvelope) {
    const parsed = testRunStepResultSchema.safeParse(data.result);
    if (!parsed.success) {
      this.logger.warn(`Invalid test run result: plan=${data.plan_id}`, data.plan_id);
      return;
    }

    const expectedDeviceId = data.device_id;
    if (!expectedDeviceId) {
      this.logger.warn(`Invalid device_id for test run result: plan=${data.plan_id}`, data.plan_id);
      return;
    }

    const { test_run_id, test_passed, data: testData } = parsed.data;

    try {
      await this.deviceTestRunsService.update(
        test_run_id,
        {
          status: 'Completed',
          testPassed: test_passed,
          data: testData,
        },
        expectedDeviceId,
      );
      this.logger.log(`Test run result stored: testRun=${test_run_id} passed=${test_passed}`, data.plan_id);
    } catch (error) {
      this.logger.error(
        `Failed to store test run result for testRun=${test_run_id}: ${getErrorMessage(error)}`,
        undefined,
        data.plan_id,
      );
    }
  }

  private async settleDispatchedAttempt(data: JobCompletedData): Promise<void> {
    const complete = data.status === 'complete';
    try {
      await settleDispatchedJob(
        this.prisma,
        data.plan_id,
        complete ? JobStatus.Completed : JobStatus.Failed,
        complete ? undefined : (data.error?.message ?? `${data.saga_name} saga failed`),
      );
    } catch (error) {
      this.logger.error(
        `Failed to settle ${data.saga_name} Job ${data.plan_id}: ${getErrorMessage(error)}`,
        undefined,
        data.plan_id,
      );
    }
  }

  /** plan_id = Job.id. Terminal settles rethrow so BullMQ retries; stage_changed is swallowed. */
  private async settleCommissionAttempt(
    planId: string,
    status: JobStatus,
    extras: SettleCommissionJobExtras = {},
    opts: { terminal?: boolean } = {},
  ): Promise<void> {
    try {
      const { count } = await settleCommissionJob(this.prisma, planId, status, extras);
      if (opts.terminal && count === 0) {
        this.logger.warn(
          `Terminal Commission Job settle was a no-op for ${planId} → ${status} (already settled or missing)`,
          planId,
        );
      }
      if (opts.terminal && count > 0 && this.eventBus) {
        emitCommissionOutcome(
          this.eventBus,
          planId,
          status === JobStatus.Completed
            ? { status: 'completed' }
            : { status: 'failed', reason: 'bridge_failed', error: extras.error ?? 'Commission saga failed' },
        );
      }
    } catch (error) {
      this.logger.error(
        `Failed to update Commission Job ${planId} to ${status}: ${getErrorMessage(error)}`,
        undefined,
        planId,
      );
      if (opts.terminal) throw error;
    }
  }

  // always enforced, in observe mode too: a zone that does not own the device never has a legitimate result for it
  private refuseForeignDevice(
    resultKind: string,
    deviceId: string,
    deviceZoneId: string | null,
    senderZone: string,
  ): typeof HANDLER_SOFT_FAIL {
    this.resultsRejected.add(1, { reason: 'device_zone_mismatch' });
    this.logger.error(
      `Refusing ${resultKind}: device ${deviceId} is in zone ${deviceZoneId ?? 'none'}, ` +
        `but the sender is zone ${senderZone}`,
    );
    return HANDLER_SOFT_FAIL;
  }

  // C11: a device-bound Job or LifecycleJob row's deviceId MUST equal the message's device_id — else a zone controller could mutate another tenant's device; no row in either table → refused unless the result kind is exempt by design (the setting decides refuse vs log); requireJobRow callers (destructive writes: failing a device) always skip.
  private async assertPlanMatchesDevice(
    planId: string,
    deviceIdRaw: string,
    opts: MissingRowOptions = {},
  ): Promise<PlanDeviceGate> {
    if (!deviceIdRaw) {
      this.logger.warn(`Skipping zone controller result: missing device_id`, planId);
      return 'skip';
    }

    let jobRecord: { deviceId: string | null } | null;
    let lifecycleJob: LifecycleJobRecord | null = null;
    try {
      jobRecord = await this.prisma.job.findUnique({ where: { id: planId }, select: { deviceId: true } });
      if (!jobRecord) {
        lifecycleJob = await LifecycleJobRecord.findByIdUnscoped(planId);
        jobRecord = lifecycleJob ? { deviceId: lifecycleJob.data.deviceId } : null;
      }
    } catch (error) {
      this.logger.error(
        `Failed to look up Job for plan ${planId}: ${getErrorMessage(error)}; skipping mutation`,
        undefined,
        planId,
      );
      return 'skip';
    }

    if (!jobRecord) {
      const outcome = describeMissingRow({ ...opts, planId, deviceId: deviceIdRaw, mode: this.correlationMode });
      if (outcome.reason && opts.observed?.has(outcome.reason)) return outcome.gate;
      if (outcome.reason) opts.observed?.add(outcome.reason);
      if (outcome.level === 'error') this.logger.error(outcome.message, undefined, planId);
      else if (outcome.level === 'warn') this.logger.warn(outcome.message, planId);
      if (outcome.reason) this.resultsRejected.add(1, { reason: outcome.reason });
      return outcome.gate;
    }

    if (jobRecord.deviceId === null) {
      // a legacy zone-level Job has no identity to correlate; a device-less lifecycle job names its zone
      if (!lifecycleJob) return 'proceed';
      const zone = this.systemZoneOf(lifecycleJob, deviceIdRaw);
      if (zone.zoneId === null || zone.matches) return 'proceed';
      this.resultsRejected.add(1, { reason: 'plan_device_mismatch' });
      this.logger.error(
        `Zone controller result correlation mismatch: plan ${planId} is a system job for zone ${zone.zoneId}, ` +
          `but message claims device_id=${deviceIdRaw}; refusing mutation`,
        undefined,
        planId,
      );
      return 'reject';
    }

    if (jobRecord.deviceId !== deviceIdRaw) {
      this.resultsRejected.add(1, { reason: 'plan_device_mismatch' });
      this.logger.error(
        `Zone controller result correlation mismatch: plan ${planId} is bound to device id=${jobRecord.deviceId}, ` +
          `but message claims device_id=${deviceIdRaw}; refusing mutation`,
        undefined,
        planId,
      );
      return 'reject';
    }

    return 'proceed';
  }

  // A plugin handler failure is isolated to that plugin: it soft-fails the message instead of retrying the shared inbox.
  private async routePluginResult(
    sagaName: string,
    result: PluginZoneControllerSagaResult,
  ): Promise<typeof HANDLER_SOFT_FAIL | undefined> {
    const handler = this.pluginResults?.handlerFor(sagaName) ?? null;
    if (handler === null) {
      const pluginId = parsePluginSagaName(sagaName)?.pluginId ?? null;
      if (pluginId !== null && this.enabledPluginIds?.has(pluginId)) {
        // An enabled plugin that never subscribed is a bug; failing the job keeps the result instead of acking it away.
        const message = `Plugin ${pluginId} is enabled but has no result handler for zone controller saga ${sagaName} (plan=${result.planId}, zone=${result.zoneId})`;
        this.logger.error(message, undefined, result.planId);
        throw new Error(message);
      }
      this.logger.warn(
        `No plugin handler for zone controller saga ${sagaName} (plan=${result.planId}, zone=${result.zoneId}); dropping ${result.kind} result`,
        result.planId,
      );
      return undefined;
    }
    try {
      await handler(result);
    } catch (error) {
      this.logger.error(
        `Plugin handler for zone controller saga ${sagaName} failed (plan=${result.planId}): ${getErrorMessage(error)}`,
        undefined,
        result.planId,
      );
      return HANDLER_SOFT_FAIL;
    }
    return undefined;
  }

  private async writeJobLog(
    planId: string,
    deviceId: string,
    level: JobLogLevel,
    message: string,
    sagaName: string,
    messageZoneId: string | undefined,
  ): Promise<void> {
    if (isJobLogSuppressed(planId, sagaName)) return;
    let zoneId: string | null;
    try {
      zoneId = await this.resolveJobLogZoneId(planId, deviceId, sagaName, messageZoneId);
    } catch (error) {
      this.logger.warn(`Skipping job log for plan ${planId}: ${getErrorMessage(error)}`, planId);
      return;
    }
    if (!zoneId) return;
    await this.jobLogWriter.write(zoneId, planId, level, message, 'ZctrlResultsConsumer');
  }

  private async resolveJobLogZoneId(
    planId: string,
    deviceId: string,
    sagaName: string,
    messageZoneId: string | undefined,
  ): Promise<string | null> {
    const job: LifecycleJobRecord | null = await LifecycleJobRecord.findByIdUnscoped(planId);
    const legacyJob =
      job === null ? await this.prisma.job.findUnique({ where: { id: planId }, select: { deviceId: true } }) : null;
    if (job === null && legacyJob === null && messageZoneId !== undefined && ZONE_KEYED_JOB_LOG_SAGAS.has(sagaName)) {
      return messageZoneId;
    }
    // a found lifecycle job decides on its own: a null deviceId means device-less, not missing
    const planDeviceId = job !== null ? job.data.deviceId : (legacyJob?.deviceId ?? null);
    if (planDeviceId) {
      if (planDeviceId !== deviceId) return null;
      const device = await this.prisma.device.findUnique({ where: { id: deviceId }, select: { zoneId: true } });
      const deviceZoneId = device?.zoneId ?? null;
      return deviceZoneId === messageZoneId ? deviceZoneId : null;
    }
    const { zoneId, matches } = this.systemZoneOf(job, deviceId);
    return matches && zoneId === messageZoneId ? zoneId : null;
  }

  // an enrichment job has no Device row: the zone controller echoes the saga payload's device_id, which is the plan id,
  // while the BullMQ job's device slot carries the zone id for the lab readers, so either one correlates
  private systemZoneOf(job: LifecycleJobRecord | null, deviceId: string): { zoneId: string | null; matches: boolean } {
    const zoneId = job?.systemZoneId() ?? null;
    if (job === null || zoneId === null) return { zoneId: null, matches: false };
    return { zoneId, matches: deviceId === job.data.id || deviceId === zoneId };
  }

  private mapPowerStepToStatus(stepName: string, status: string, actionType?: string): string | null {
    if (stepName === 'power_off' && status === 'running') return 'Shutting Down';
    if (stepName === 'verify_power_off' && status === 'complete') return 'Powered Off';
    if (stepName === 'power_on' && status === 'running') return 'Starting';
    if (stepName === 'verify_power_on' && status === 'complete' && actionType === 'power_on') return 'Running';
    return null;
  }

  private async writeServerPowerStatus(
    deviceId: string,
    powerStatus: ServerPowerStatus | null,
    jobId: string,
    action: string,
    source: PowerChangeSource,
    opts?: { rejectTerminalPlan?: boolean },
  ) {
    try {
      // Only bridge writes carry a plan_id; phone_home carries boot_id.
      if (source === 'bridge') {
        if (await this.isSupersededLifecycleWrite(deviceId, jobId)) {
          this.logger.warn(
            `Skipping stale powerStatus write (${action}) for device ${deviceId}: plan ${jobId} predates the device's ` +
              `last applied lifecycle job (replayed/out-of-order zone controller result)`,
            jobId,
          );
          return;
        }
        if (opts?.rejectTerminalPlan && (await this.isTerminalPlan(jobId))) {
          this.logger.warn(
            `Skipping stale powerStatus write (${action}) for device ${deviceId}: plan ${jobId} is already terminal`,
            jobId,
          );
          return;
        }
      }
      // UPDATE-only: power telemetry must never CREATE the Server row — it would be born at the INVENTORY default, no-oping the qualify claim.
      const { count } = await withPowerChangeSource(source, () =>
        this.prisma.server.updateMany({
          where: { deviceId, device: { deletedAt: null } },
          data: { powerStatus },
        }),
      );
      if (count > 0) {
        this.deviceTelemetrySync.markDirty([deviceId]);
        this.logger.log(`Device ${deviceId} powerStatus ${action}`, jobId);
      }
    } catch (error) {
      this.logger.error(`Failed to update device ${deviceId} powerStatus: ${getErrorMessage(error)}`, undefined, jobId);
    }
  }

  private async updateDevicePowerStatus(
    deviceId: string,
    powerStatus: string,
    jobId: string,
    source: PowerChangeSource = 'bridge',
    opts?: { rejectTerminalPlan?: boolean },
  ) {
    const typed = powerWordToServerPowerStatus(powerStatus);
    if (!typed) {
      this.logger.warn(`Unmappable power status '${powerStatus}' for device ${deviceId}; skipping`, jobId);
      return;
    }
    await this.writeServerPowerStatus(deviceId, typed, jobId, `updated to ${powerStatus}`, source, opts);
  }

  private async clearDevicePowerStatus(deviceId: string, jobId: string) {
    await this.writeServerPowerStatus(deviceId, null, jobId, 'cleared (power saga failed)', 'bridge');
  }

  // the observed BIOS state lands before the saga ends, so a plan that fails after this step still leaves the
  // true state behind
  private async recordTeeConfigResult(
    data: JobResultEnvelope,
    observed: Set<string>,
  ): Promise<typeof HANDLER_SOFT_FAIL | undefined> {
    const parsed = teeConfigStepResultSchema.safeParse(data.result);
    if (!parsed.success) {
      this.logger.warn(
        `Invalid tee_config result from device ${data.device_id}: ${parsed.error.message}`,
        data.plan_id,
      );
      return;
    }
    const teeEnabled = observedTeeState(parsed.data);
    if (teeEnabled === null) return;

    const gate = await this.assertPlanMatchesDevice(data.plan_id, data.device_id, { observed });
    if (gate !== 'proceed') return gate === 'reject' ? HANDLER_SOFT_FAIL : undefined;
    if (await this.isSupersededLifecycleWrite(data.device_id, data.plan_id)) {
      this.logger.warn(
        `Skipping stale teeEnabled write for device ${data.device_id}: plan ${data.plan_id} predates the device's ` +
          `last applied lifecycle job (replayed/out-of-order zone controller result)`,
        data.plan_id,
      );
      return;
    }
    await this.writeServerTeeEnabled(data.device_id, teeEnabled, data.plan_id);
  }

  private async writeServerTeeEnabled(deviceId: string, teeEnabled: boolean, planId: string) {
    try {
      // UPDATE-only: a step result must never CREATE the Server row (same rule as writeServerPowerStatus)
      const { count } = await this.prisma.server.updateMany({
        where: { deviceId, device: { deletedAt: null } },
        data: { teeEnabled, teeEnabledObservedAt: new Date() },
      });
      if (count > 0) this.logger.log(`Device ${deviceId} teeEnabled recorded from tee_config: ${teeEnabled}`, planId);
    } catch (error) {
      this.logger.error(
        `Failed to record teeEnabled for device ${deviceId}: ${getErrorMessage(error)}`,
        undefined,
        planId,
      );
    }
  }

  private async revokeHydraOsLiveAfterDeprovision(deviceId: string, planId: string): Promise<void> {
    try {
      await this.deviceTokensService.revokeHydraOsLiveTokensForDevice(
        deviceId,
        DeviceTokenRevocationReason.DEPLOYMENT_ENDED,
        `Deprovision saga completed for device ${deviceId} (plan ${planId})`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to revoke Hydra OS Live tokens after deprovision for device ${deviceId}: ${getErrorMessage(error)}`,
        undefined,
        planId,
      );
    }
  }

  private async updateServerLifecycle(
    deviceId: string,
    status: string,
    jobId: string,
    source: 'saga_result' | 'saga_completed',
  ) {
    try {
      if (await this.isSupersededLifecycleWrite(deviceId, jobId)) {
        this.logger.warn(
          `Skipping stale lifecycle write '${status}' for device ${deviceId}: plan ${jobId} predates the device's ` +
            `last applied lifecycle job (replayed/out-of-order zone controller result)`,
          jobId,
        );
        return;
      }
      const lifecycleStatus = statusSlugToServerLifecycle(status);
      // Read-only liveness gate (same soft-delete rule as writeServerPowerStatus); deliberately no writes yet —
      // lastJobId must not advance ahead of the status write, or a failure below would drop the retried write.
      const device = await this.prisma.device.findUnique({
        where: { id: deviceId, deletedAt: null },
        select: { id: true },
      });
      if (!device) {
        this.logger.warn(`Skipping lifecycle write '${status}' for missing or soft-deleted device ${deviceId}`, jobId);
        return;
      }
      // One createMany wins on the unique deviceId and the conditional updateMany counts 1 only on a real flip; the counter
      // fires right after, so no later write strands it. Only a write that fails the server names this plan as the cause.
      const isFailure = lifecycleStatus === ServerLifecycleStatus.FAILED;
      const cause = isFailure ? { jobId } : null;
      const qualifiedGuard = isFailure ? { NOT: QUALIFIED_AWAITING_ACK } : {};
      const outcome = await withTransitionCause(cause, async () => {
        const { count: created } = await this.prisma.server.createMany({
          data: [{ deviceId, lifecycleStatus }],
          skipDuplicates: true,
        });
        let transitioned = created === 1;
        if (!transitioned) {
          const { count } = await this.prisma.server.updateMany({
            where: {
              deviceId,
              device: { deletedAt: null },
              lifecycleStatus: { not: lifecycleStatus },
              ...qualifiedGuard,
            },
            data: { lifecycleStatus },
          });
          transitioned = count === 1;
        }
        if (!transitioned && isFailure) {
          const qualified = await this.prisma.server.count({
            where: { deviceId, device: { deletedAt: null }, AND: [QUALIFIED_AWAITING_ACK] },
          });
          if (qualified > 0) return { held: true, created: false };
        }
        if (transitioned) {
          this.lifecycleTransitions.add(1, { to_status: lifecycleStatus, source });
        }
        // lastJobId last: a failure here leaves it stale, which biases the
        // superseded-check toward re-applying — the safe direction.
        await this.prisma.device.update({
          where: { id: deviceId, deletedAt: null },
          data: { lastJobId: jobId },
        });
        return { held: false, created: created === 1 };
      });
      if (outcome.held) {
        this.logger.warn(
          `Ignoring failed result for qualified device ${deviceId} awaiting acknowledge (held at INVENTORY)`,
          jobId,
        );
        return;
      }
      await this.republishDeviceRecord(deviceId, jobId, `lifecycle ${status}`);
      this.logger.log(`Device ${deviceId} lifecycle status updated to ${status}`, jobId);
      // a first-commission wipe report is held until this row exists, and a later superseded failure never reaches qualify's persist
      if (outcome.created) {
        try {
          await this.sanitizationReportService.persistPending(deviceId);
        } catch (error) {
          this.logger.error(
            `Failed to persist held sanitization reports for device ${deviceId}: ${getErrorMessage(error)}`,
            undefined,
            jobId,
          );
        }
      }
    } catch (error) {
      this.logger.error(
        `Failed to update device ${deviceId} lifecycle status: ${getErrorMessage(error)}`,
        undefined,
        jobId,
      );
    }
  }

  // Replay guard: sealing authenticates the sender but doesn't bound replay (freshness is deliberately advisory — see SealedEnvelopeService.warnIfStale); unestablishable ordering is allowed through so legitimate forward transitions never drop.
  private async isSupersededLifecycleWrite(deviceId: string, incomingJobId: string): Promise<boolean> {
    const device = await this.prisma.device.findUnique({
      where: { id: deviceId },
      select: { lastJobId: true },
    });
    const lastJobId = device?.lastJobId;
    if (!lastJobId || lastJobId === incomingJobId) return false;

    const [incoming, last] = await Promise.all([this.planCreatedAt(incomingJobId), this.planCreatedAt(lastJobId)]);
    if (incoming === null || last === null) return false;
    return incoming < last;
  }

  private async planCreatedAt(planId: string): Promise<Date | null> {
    const job = await this.prisma.job.findUnique({ where: { id: planId }, select: { createdAt: true } });
    if (job) return job.createdAt;
    const lifecycleJob = await this.prisma.lifecycleJob.findUnique({
      where: { id: planId },
      select: { createdAt: true },
    });
    return lifecycleJob?.createdAt ?? null;
  }

  private async isTerminalPlan(planId: string): Promise<boolean> {
    const lifecycleJob = await this.prisma.lifecycleJob.findUnique({
      where: { id: planId },
      select: { phase: true },
    });
    if (lifecycleJob) return TERMINAL_PHASES.has(lifecycleJob.phase);
    const job = await this.prisma.job.findUnique({ where: { id: planId }, select: { status: true } });
    return job?.status === JobStatus.Completed || job?.status === JobStatus.Failed;
  }
}

export class PlaintextAfterActivationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlaintextAfterActivationError';
  }
}

export class ZoneCorrelationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZoneCorrelationError';
  }
}

const secretRevealedSchema = z.object({
  request_id: z.string(),
  device_id: z.string(),
  zone_prefix: z.string().optional(),
  secret: z.record(z.string()),
});

// Trust-gate rejection reason for a resolveInboundData failure, matched on typed error classes (never message
// text). SealOpenError carries its stable reason set; SyntaxError = bad opened JSON; null for transient (non-gate) errors.
function inboundRejectionReason(error: unknown): string | null {
  if (error instanceof PlaintextAfterActivationError) return 'plaintext_after_activation';
  if (error instanceof ZoneCorrelationError) return 'zone_correlation';
  if (error instanceof SealOpenError) return error.reason ?? 'seal_open_failed';
  if (error instanceof SyntaxError) return 'malformed_plaintext';
  return null;
}

// The sending zone UUID. Result bodies carry `zone_prefix`; render.request
// carries `zone_id`. Both equal the zone UUID (= BullMQ prefix).
function zonePrefixOf(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  const candidate = value.zone_prefix ?? value.zone_id;
  return typeof candidate === 'string' ? candidate : undefined;
}

// Pointer to an offloaded job.result payload at results:work:data:{ref}.
function resultRefOf(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  return typeof value.result_ref === 'string' ? value.result_ref : undefined;
}
