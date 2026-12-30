import { ENRICH_PLAN_TTL_S, NULL_LOGGER, isRecord } from '@repo/utils';
import { getErrorMessage } from '../common/error-utils';

import type { AtRestEncryptor } from '@repo/crypto';
import { mergePlanHostReset } from './host-reset';
import { SagaLoggerLike } from './notifications.service';
import type { LifecyclePlan, LifecyclePlanStep, LifecyclePlanStepResult } from './plan.types';
import { getSagaDef } from './saga-registry';
import type { HostResetRecord, SagaSteps } from './saga.types';
import { coerceStatus, transitionTimestamps } from './state.service';
import { JobStatus, TERMINAL_STATUSES } from './state.types';

export interface RedisLike {
  get(key: string): Promise<string | Buffer | null>;
  set(key: string, value: string, opts?: { ex?: number }): Promise<unknown>;
  setIfUnchanged(key: string, expected: string | null, value: string, opts: { ex: number }): Promise<boolean>;
  scan(pattern: string): Promise<string[]>;
}

export interface ResumablePlan {
  planId: string;
  sagaName: string;
  payload: Record<string, unknown>;
  deviceId: string | number;
  jobId?: string;
}

const PLAN_TTL_OVERRIDES: Record<string, number> = {
  device_health_check: 60,
  inventory_collection: 3300,
  enrich_via_pxe: ENRICH_PLAN_TTL_S,
};

const PLAN_WRITE_ATTEMPTS = 5;

const ENCRYPTED_PAYLOAD_KEY = '_enc_original_payload';
const ENCRYPTED_RESULT_KEY = '_enc_result';
let warnedMissingEncryptor = false;

function nowSec(): number {
  return Date.now() / 1000;
}

export const HARDWARE_TOUCHED_KEY = 'hardware_touched';

export function planHardwareTouched(plan: unknown): boolean {
  return isRecord(plan) && isRecord(plan.metadata) && plan.metadata[HARDWARE_TOUCHED_KEY] === true;
}

export function planStatusFromSteps(steps: LifecyclePlanStep[]): JobStatus {
  if (steps.some((s) => s.status === JobStatus.FAILED)) return JobStatus.FAILED;
  if (steps.some((s) => s.status === JobStatus.CANCELLED)) return JobStatus.CANCELLED;
  if (steps.length > 0 && steps.every((s) => s.status === JobStatus.COMPLETED)) {
    return JobStatus.COMPLETED;
  }
  if (steps.some((s) => s.status === JobStatus.RUNNING)) return JobStatus.RUNNING;
  return JobStatus.PENDING;
}

export function transitionPlanStep(
  plan: LifecyclePlan,
  args: {
    stepName: string;
    status: unknown;
    error?: string | null;
    result?: LifecyclePlanStepResult | null;
    queueName?: string | null;
    jobId?: string | null;
    now?: number;
    hardwareTouched?: boolean;
  },
): LifecyclePlan {
  const nextStatus = coerceStatus(args.status);
  const now = args.now ?? nowSec();

  const nextSteps: LifecyclePlanStep[] = [];
  let matched = false;
  for (const step of plan.steps) {
    if (step.step_name !== args.stepName) {
      nextSteps.push(step);
      continue;
    }
    matched = true;
    const { startedAt, completedAt } = transitionTimestamps({
      status: nextStatus,
      startedAt: step.started_at,
      completedAt: step.completed_at,
      now,
    });
    nextSteps.push({
      ...step,
      status: nextStatus,
      started_at: startedAt,
      completed_at: completedAt,
      error: args.error !== undefined && args.error !== null ? args.error : step.error,
      result: args.result !== undefined && args.result !== null ? args.result : step.result,
      queue_name: args.queueName !== undefined && args.queueName !== null ? args.queueName : step.queue_name,
      job_id: args.jobId !== undefined && args.jobId !== null ? args.jobId : step.job_id,
    });
  }

  if (!matched) return plan;

  const metadata =
    args.hardwareTouched === true
      ? mergePreservingOrder(plan.metadata, { [HARDWARE_TOUCHED_KEY]: true })
      : plan.metadata;
  // the hub cancels by writing the plan status alone, so recomputing it from the steps would undo the cancel
  // when the step in flight settles and the runner would go on to the next step
  const planStatus = plan.status === JobStatus.CANCELLED ? JobStatus.CANCELLED : planStatusFromSteps(nextSteps);
  const planTimestamps = transitionTimestamps({
    status: planStatus,
    startedAt: plan.started_at,
    completedAt: plan.completed_at,
    now,
  });
  let completedAt = planTimestamps.completedAt;
  if (!TERMINAL_STATUSES.has(planStatus)) {
    completedAt = null;
  }

  let planError = plan.error;
  if (planStatus === JobStatus.FAILED || planStatus === JobStatus.CANCELLED) {
    if (args.error !== undefined && args.error !== null) {
      planError = args.error;
    } else {
      const firstErr = nextSteps.find(
        (s) => (s.status === JobStatus.FAILED || s.status === JobStatus.CANCELLED) && Boolean(s.error),
      );
      planError = firstErr ? firstErr.error : plan.error;
    }
  } else if (planStatus === JobStatus.COMPLETED) {
    planError = null;
  }

  return {
    ...plan,
    status: planStatus,
    started_at: planTimestamps.startedAt,
    completed_at: completedAt,
    error: planError,
    steps: nextSteps,
    metadata,
  };
}

export function rewindStepsFrom(plan: LifecyclePlan, args: { rewindTo: string; failedStep: string }): LifecyclePlan {
  if (plan.status === JobStatus.CANCELLED) return plan;
  const rewindIndex = plan.steps.findIndex((s) => s.step_name === args.rewindTo);
  if (rewindIndex === -1) {
    return plan;
  }

  const nextSteps: LifecyclePlanStep[] = plan.steps.map((step, i) => {
    if (i < rewindIndex) return step;
    if (step.step_name === args.failedStep) {
      return {
        ...step,
        status: JobStatus.PENDING,
        started_at: null,
        completed_at: null,
        error: null,
        result: null,
        attempt: step.attempt + 1,
      };
    }
    return {
      ...step,
      status: JobStatus.PENDING,
      started_at: null,
      completed_at: null,
      error: null,
      result: null,
    };
  });

  return {
    ...plan,
    status: JobStatus.RUNNING,
    completed_at: null,
    error: null,
    steps: nextSteps,
    metadata: mergePreservingOrder(plan.metadata, { rewound: true }),
  };
}

export function serializeLifecyclePlan(plan: LifecyclePlan): Record<string, unknown> {
  return {
    ...plan.extraFields,
    plan_id: plan.plan_id,
    device_id: plan.device_id,
    job_class: plan.job_class,
    status: plan.status,
    created_at: plan.created_at,
    started_at: plan.started_at,
    completed_at: plan.completed_at,
    error: plan.error,
    metadata: { ...plan.metadata },
    steps: plan.steps.map((step) => ({
      ...step.extraFields,
      step_name: step.step_name,
      operation: step.operation,
      status: step.status,
      created_at: step.created_at,
      started_at: step.started_at,
      completed_at: step.completed_at,
      error: step.error,
      result: step.result,
      job_id: step.job_id,
      queue_name: step.queue_name,
      attempt: step.attempt,
    })),
  };
}

function mergePreservingOrder(
  base: Record<string, unknown>,
  updates: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(base)) {
    out[k] = Object.prototype.hasOwnProperty.call(updates, k) ? updates[k] : v;
  }
  for (const [k, v] of Object.entries(updates)) {
    if (!Object.prototype.hasOwnProperty.call(out, k)) out[k] = v;
  }
  return out;
}

function asNumber(raw: unknown, fallback: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw !== '') {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) throw new Error(`could not convert string to float: '${raw}'`);
    return parsed;
  }
  return fallback;
}

function asNullableNumber(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function asNullableString(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  return String(raw);
}

function asResult(raw: unknown): LifecyclePlanStepResult {
  if (raw === undefined) return null;
  return raw;
}

function strictInt(raw: unknown, fallback: number): number {
  if (raw === null || raw === undefined || raw === 0 || raw === '') return fallback;
  if (typeof raw === 'boolean') return raw ? 1 : 0;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) throw new Error(`cannot convert non-finite number to integer: ${raw}`);
    return Math.trunc(raw);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^[+-]?\d+$/.test(trimmed)) {
      throw new Error(`invalid integer: '${raw}'`);
    }
    return parseInt(trimmed, 10);
  }
  throw new Error(`expected string or number, got '${typeof raw}'`);
}

const KNOWN_PLAN_FIELDS = {
  plan_id: true,
  device_id: true,
  job_class: true,
  status: true,
  created_at: true,
  started_at: true,
  completed_at: true,
  error: true,
  metadata: true,
  steps: true,
} satisfies Record<Exclude<keyof LifecyclePlan, 'extraFields'>, true>;

const KNOWN_STEP_FIELDS = {
  step_name: true,
  operation: true,
  status: true,
  created_at: true,
  started_at: true,
  completed_at: true,
  error: true,
  result: true,
  job_id: true,
  queue_name: true,
  attempt: true,
} satisfies Record<Exclude<keyof LifecyclePlanStep, 'extraFields'>, true>;

function unknownFields(
  raw: Record<string, unknown>,
  known: Readonly<Record<string, true>>,
): { extraFields?: Record<string, unknown> } {
  const extra: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!Object.prototype.hasOwnProperty.call(known, key)) extra[key] = value;
  }
  return Object.keys(extra).length > 0 ? { extraFields: extra } : {};
}

export function deserializeLifecyclePlan(data: Record<string, unknown>): LifecyclePlan {
  const now = nowSec();
  const rawSteps: unknown[] = Array.isArray(data.steps) ? data.steps : [];
  const steps: LifecyclePlanStep[] = rawSteps.map((raw) => {
    const r: Record<string, unknown> = isRecord(raw) ? raw : {};
    return {
      step_name: String(r.step_name || ''),
      operation: String(r.operation || ''),
      status: coerceStatus(r.status),
      created_at: r.created_at ? asNumber(r.created_at, now) : now,
      started_at: asNullableNumber(r.started_at),
      completed_at: asNullableNumber(r.completed_at),
      error: asNullableString(r.error),
      result: asResult(r.result),
      job_id: asNullableString(r.job_id),
      queue_name: asNullableString(r.queue_name),
      attempt: strictInt(r.attempt, 0),
      ...unknownFields(r, KNOWN_STEP_FIELDS),
    };
  });

  return {
    plan_id: String(data.plan_id || ''),
    device_id: data.device_id ?? null,
    job_class: String(data.job_class || 'lifecycle'),
    status: coerceStatus(data.status),
    created_at: data.created_at ? asNumber(data.created_at, now) : now,
    started_at: asNullableNumber(data.started_at),
    completed_at: asNullableNumber(data.completed_at),
    error: asNullableString(data.error),
    metadata: isRecord(data.metadata) ? { ...data.metadata } : {},
    steps,
    ...unknownFields(data, KNOWN_PLAN_FIELDS),
  };
}

export interface PlanManagerConfig {
  redisKeyPrefix: string;
  defaultJobTtlSeconds: number;
}

const PLAN_CACHE_MAX = 5000;

class BoundedPlanCache {
  private readonly entries = new Map<string, LifecyclePlan>();

  constructor(private readonly max: number) {}

  get(planId: string): LifecyclePlan | undefined {
    return this.entries.get(planId);
  }

  set(planId: string, plan: LifecyclePlan): void {
    this.entries.delete(planId);
    this.entries.set(planId, plan);
    if (this.entries.size > this.max) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
  }

  delete(planId: string): boolean {
    return this.entries.delete(planId);
  }

  get size(): number {
    return this.entries.size;
  }
}

export class PlanManagerService {
  private readonly plans = new BoundedPlanCache(PLAN_CACHE_MAX);
  private readonly logger: SagaLoggerLike;
  private readonly config: PlanManagerConfig;
  private readonly redis: RedisLike;

  constructor(
    config: PlanManagerConfig,
    redis: RedisLike,
    logger?: SagaLoggerLike,
    private readonly encryptor?: AtRestEncryptor,
  ) {
    if (redis === null || redis === undefined) {
      throw new Error(
        'PlanManagerService requires a RedisLike client: without Redis, lifecycle plans live only in process memory and are lost on restart, breaking cross-process saga lookup and crash recovery',
      );
    }
    this.config = config;
    this.redis = redis;
    this.logger = logger ?? NULL_LOGGER;
  }

  private redisKey(planId: string): string {
    return `${this.config.redisKeyPrefix}:plan:${planId}`;
  }

  async start(): Promise<void> {}

  private planTtl(plan: LifecyclePlan): number {
    return PLAN_TTL_OVERRIDES[plan.job_class] ?? this.config.defaultJobTtlSeconds;
  }

  private serializeForRedis(plan: LifecyclePlan): string {
    const serialized = serializeLifecyclePlan(plan);
    const metadata = { ...plan.metadata };
    if (Object.prototype.hasOwnProperty.call(metadata, 'original_payload')) {
      if (this.encryptor !== undefined) {
        metadata[ENCRYPTED_PAYLOAD_KEY] = this.encryptor.encrypt(JSON.stringify(metadata.original_payload));
        delete metadata.original_payload;
      } else {
        this.warnMissingEncryptor();
      }
    }
    serialized.metadata = metadata;
    serialized.steps = this.encryptStepResults(plan.job_class, serialized.steps);
    return JSON.stringify(serialized);
  }

  private async persistPlan(plan: LifecyclePlan): Promise<void> {
    this.plans.set(plan.plan_id, plan);
    const key = this.redisKey(plan.plan_id);
    try {
      await this.redis.set(key, this.serializeForRedis(plan), { ex: this.planTtl(plan) });
    } catch (error) {
      this.logger.warn(
        `Failed to persist lifecycle plan ${plan.plan_id} to Redis: ${getErrorMessage(error)} (key=${key})`,
      );
    }
  }

  private async readPlan(planId: string): Promise<{ raw: string | null; plan: LifecyclePlan | null }> {
    const stored = await this.redis.get(this.redisKey(planId));
    const raw = stored ? (typeof stored === 'string' ? stored : stored.toString('utf8')) : null;
    if (raw !== null) {
      try {
        const plan = this.deserializeFromRedis(raw);
        this.plans.set(plan.plan_id, plan);
        return { raw, plan };
      } catch (error) {
        this.logger.warn(`Failed to decode lifecycle plan ${planId} from Redis: ${getErrorMessage(error)}`);
      }
    }
    return { raw, plan: this.plans.get(planId) ?? null };
  }

  // Writes only while the stored plan is still the one that was read: a concurrent writer (the hub cancel, a
  // phone-home step write) makes the write miss, and the change is applied again to a fresh read.
  private async mutatePlan(
    planId: string,
    change: (plan: LifecyclePlan) => LifecyclePlan | null,
  ): Promise<LifecyclePlan | null> {
    const key = this.redisKey(planId);
    let lastWritten: string | null = null;
    for (let attempt = 1; attempt <= PLAN_WRITE_ATTEMPTS; attempt++) {
      const { raw, plan } = await this.readPlan(planId);
      if (plan === null) return null;
      // a replayed command whose first reply was lost reports a miss for a write that applied: applying the change
      // again would count a recovery attempt twice
      if (lastWritten !== null && raw === lastWritten) return plan;
      const next = change(plan);
      if (next === null || next === plan) return plan;
      let applied: boolean;
      try {
        lastWritten = this.serializeForRedis(next);
        applied = await this.redis.setIfUnchanged(key, raw, lastWritten, { ex: this.planTtl(next) });
      } catch (error) {
        this.plans.set(next.plan_id, next);
        this.logger.warn(`Failed to persist lifecycle plan ${planId} to Redis: ${getErrorMessage(error)} (key=${key})`);
        return next;
      }
      if (applied) {
        this.plans.set(next.plan_id, next);
        return next;
      }
    }
    this.logger.error(
      `Gave up writing lifecycle plan ${planId} after ${PLAN_WRITE_ATTEMPTS} attempts: the plan kept changing (key=${key})`,
    );
    return null;
  }

  async getPlan(planId: string): Promise<LifecyclePlan | null> {
    return (await this.readPlan(planId)).plan;
  }

  async scanResumablePlans(args: {
    graceSecs: number;
    staleSecs: number;
    batchSize: number;
  }): Promise<ResumablePlan[]> {
    const keys = await this.redis.scan(`${this.config.redisKeyPrefix}:plan:*`);
    const now = nowSec();
    const results: ResumablePlan[] = [];
    for (const key of keys) {
      if (results.length >= args.batchSize) break;
      try {
        const raw = await this.redis.get(key);
        if (!raw) continue;
        const plan = this.deserializeFromRedis(raw);
        if (TERMINAL_STATUSES.has(plan.status)) continue;
        if (plan.created_at >= now - args.graceSecs) continue;
        if (!plan.steps.some((step) => step.status === JobStatus.PENDING || step.status === JobStatus.RUNNING))
          continue;
        if (
          plan.steps.some(
            (step) =>
              step.status === JobStatus.RUNNING && step.started_at !== null && step.started_at > now - args.staleSecs,
          )
        ) {
          continue;
        }
        const payload = plan.metadata.original_payload;
        if (!isRecord(payload)) continue;
        const jobId = plan.metadata.bullmq_job_id;
        results.push({
          planId: plan.plan_id,
          sagaName: String(plan.metadata.saga_name ?? plan.job_class),
          payload,
          deviceId:
            typeof plan.device_id === 'string' || typeof plan.device_id === 'number'
              ? plan.device_id
              : String(plan.device_id ?? ''),
          ...(typeof jobId === 'string' ? { jobId } : {}),
        });
      } catch (error) {
        this.logger.warn(`Failed to decode lifecycle plan at ${key}: ${getErrorMessage(error)}`);
      }
    }
    return results;
  }

  async backfillOriginalPayload(planId: string, payload: Record<string, unknown>): Promise<void> {
    await this.mutatePlan(planId, (plan) =>
      Object.prototype.hasOwnProperty.call(plan.metadata, 'original_payload')
        ? null
        : { ...plan, metadata: { ...plan.metadata, original_payload: payload } },
    );
  }

  private deserializeFromRedis(raw: string | Buffer): LifecyclePlan {
    const text = typeof raw === 'string' ? raw : raw.toString('utf8');
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) throw new TypeError('Lifecycle plan must be an object');
    const metadata = isRecord(parsed.metadata) ? { ...parsed.metadata } : {};
    const encryptedPayload = metadata[ENCRYPTED_PAYLOAD_KEY];
    if (typeof encryptedPayload === 'string') {
      if (this.encryptor !== undefined) {
        const payload: unknown = JSON.parse(this.encryptor.decrypt(encryptedPayload));
        metadata.original_payload = payload;
        delete metadata[ENCRYPTED_PAYLOAD_KEY];
      } else {
        this.warnMissingEncryptor();
      }
    } else if (this.encryptor !== undefined && Object.prototype.hasOwnProperty.call(metadata, 'original_payload')) {
      delete metadata.original_payload;
      this.logger.warn(
        `Ignoring plaintext original_payload on lifecycle plan ${String(parsed.plan_id)}: payloads at rest must be encrypted`,
      );
    }
    const steps = Array.isArray(parsed.steps) ? parsed.steps.map((step) => this.decryptStepResult(step)) : parsed.steps;
    return deserializeLifecyclePlan({ ...parsed, metadata, steps });
  }

  // only flagged steps: the hub reads other steps' results (wait deadlines, reasons) from the plan in clear
  private encryptStepResults(sagaName: string, steps: unknown): unknown {
    const flagged = new Set(
      (getSagaDef(sagaName)?.steps ?? []).filter((def) => def.encryptResult === true).map((def) => def.name),
    );
    if (flagged.size === 0 || !Array.isArray(steps)) return steps;
    if (this.encryptor === undefined) {
      this.warnMissingEncryptor();
      return steps;
    }
    const encryptor = this.encryptor;
    return steps.map((step: unknown) => {
      if (
        !isRecord(step) ||
        !flagged.has(String(step.step_name)) ||
        step.result === null ||
        step.result === undefined
      ) {
        return step;
      }
      return { ...step, result: null, [ENCRYPTED_RESULT_KEY]: encryptor.encrypt(JSON.stringify(step.result)) };
    });
  }

  private decryptStepResult(step: unknown): unknown {
    if (!isRecord(step)) return step;
    const encrypted = step[ENCRYPTED_RESULT_KEY];
    if (typeof encrypted !== 'string') return step;
    if (this.encryptor === undefined) {
      this.warnMissingEncryptor();
      return step;
    }
    const decrypted = { ...step, result: JSON.parse(this.encryptor.decrypt(encrypted)) };
    delete decrypted[ENCRYPTED_RESULT_KEY];
    return decrypted;
  }

  private warnMissingEncryptor(): void {
    if (warnedMissingEncryptor) return;
    warnedMissingEncryptor = true;
    this.logger.warn('Plan payload encryption is unavailable because no encryptor is configured');
  }

  async createPlanFromSaga(args: {
    planId: string;
    deviceId: unknown;
    jobClass: string;
    sagaDef: SagaSteps;
    queueName?: string | null;
    metadata?: Record<string, unknown>;
  }): Promise<LifecyclePlan> {
    const now = nowSec();
    const steps: LifecyclePlanStep[] = args.sagaDef.steps.map((stepDef) => ({
      step_name: stepDef.name,
      operation: stepDef.operation ?? '',
      status: JobStatus.PENDING,
      created_at: now,
      started_at: null,
      completed_at: null,
      error: null,
      result: null,
      job_id: null,
      queue_name: args.queueName ?? null,
      attempt: 0,
    }));

    const plan: LifecyclePlan = {
      plan_id: args.planId,
      device_id: args.deviceId,
      job_class: args.jobClass,
      status: JobStatus.PENDING,
      created_at: now,
      started_at: null,
      completed_at: null,
      error: null,
      metadata: { ...(args.metadata ?? {}) },
      steps,
    };

    await this.persistPlan(plan);
    return plan;
  }

  async persistInitialPlan(planId: string, sagaName: string, deviceId: unknown, queueName: string): Promise<boolean> {
    const sagaDef = getSagaDef(sagaName);
    if (sagaDef === null) {
      this.logger.warn(`Cannot persist zone-controller-local plan ${planId}: unknown saga '${sagaName}'`);
      return false;
    }
    if ((await this.getPlan(planId)) !== null) return true;
    await this.createPlanFromSaga({
      planId,
      deviceId,
      jobClass: sagaName,
      sagaDef,
      queueName,
      metadata: { saga_name: sagaName },
    });
    // persistPlan swallows Redis write errors, and getPlan would be satisfied by the
    // in-memory copy it wrote first, so read the key back to confirm durability.
    if ((await this.redis.get(this.redisKey(planId))) === null) {
      this.logger.warn(`Plan ${planId} was not durably written to Redis; skipping enqueue`);
      return false;
    }
    return true;
  }

  async updateStepStatus(args: {
    planId: string;
    stepName: string;
    status: JobStatus;
    error?: string | null;
    result?: LifecyclePlanStepResult | null;
    queueName?: string | null;
    jobId?: string | null;
    hardwareTouched?: boolean;
  }): Promise<void> {
    await this.mutatePlan(args.planId, (current) =>
      transitionPlanStep(current, {
        stepName: args.stepName,
        status: args.status,
        error: args.error ?? null,
        result: args.result ?? null,
        queueName: args.queueName ?? null,
        jobId: args.jobId ?? null,
        ...(args.hardwareTouched === true ? { hardwareTouched: true } : {}),
      }),
    );
  }

  async recordHostReset(args: { planId: string; stepName: string; record: HostResetRecord }): Promise<void> {
    await this.mutatePlan(args.planId, (current) => {
      const metadata = mergePlanHostReset(current.metadata, args.stepName, args.record);
      return metadata === null ? null : { ...current, metadata };
    });
  }

  async failPlan(planId: string, error: string): Promise<void> {
    await this.mutatePlan(planId, (current) => {
      const now = nowSec();
      const steps = current.steps.map((step) => {
        if (TERMINAL_STATUSES.has(step.status)) return step;

        const { completedAt } = transitionTimestamps({
          status: JobStatus.CANCELLED,
          startedAt: step.started_at,
          completedAt: step.completed_at,
          now,
        });
        return {
          ...step,
          status: JobStatus.CANCELLED,
          completed_at: completedAt,
        };
      });
      return {
        ...current,
        status: current.status === JobStatus.CANCELLED ? JobStatus.CANCELLED : JobStatus.FAILED,
        error,
        completed_at: now,
        steps,
      };
    });
  }

  async rewindPlan(args: { planId: string; rewindTo: string; failedStep: string }): Promise<LifecyclePlan | null> {
    return this.mutatePlan(args.planId, (current) => {
      if (!current.steps.some((step) => step.step_name === args.rewindTo)) {
        this.logger.error(
          `Cannot rewind plan ${args.planId}: rewindTo '${args.rewindTo}' (from failed step '${args.failedStep}') matches no plan step; rollback skipped`,
        );
      }
      return rewindStepsFrom(current, { rewindTo: args.rewindTo, failedStep: args.failedStep });
    });
  }
}
