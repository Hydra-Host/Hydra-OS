import { ActiveRecordRegistry, createActiveRecord } from '@repo/active-record';
import type { LifecycleJobEventWarning } from '@repo/api-client';
import { LifecycleJobPhase, Prisma, type JobType, type LifecycleJob, type LifecycleJobEvent } from '@repo/database';
import { paginateQuery, type PaginatedResult, type PaginationQuery } from '@repo/database/pagination';
import { lifecycleJobPaginationConfig } from './lifecycle-job.pagination';
import { LifecycleJobPersistenceSchema, SystemJobPayloadSchema } from './lifecycle-job.schema';
import { assertTransition } from './lifecycle-state.machine';

/** Inbound paths (results consumer, grace timer, watchdog) have no request context — load via the `*Unscoped` finders; mutate `phase` only through the transition methods. */
export class LifecycleJobRecord extends createActiveRecord(LifecycleJobPersistenceSchema, 'lifecycleJob', {
  tenantField: 'organizationId',
}) {
  authorize(): this {
    return this.transition(LifecycleJobPhase.AUTHORIZING);
  }

  schedule(at: Date): this {
    this.assertPhase(LifecycleJobPhase.SCHEDULED);
    return this.set({ phase: LifecycleJobPhase.SCHEDULED, scheduledAt: at });
  }

  /** Keeps the first dispatch time: a resume retry re-walks DISPATCHED for work the bridge already has. */
  dispatch(): this {
    this.assertPhase(LifecycleJobPhase.DISPATCHED);
    return this.set({ phase: LifecycleJobPhase.DISPATCHED, dispatchedAt: this.data.dispatchedAt ?? new Date() });
  }

  defer(deferredBy: string | null): this {
    this.assertPhase(LifecycleJobPhase.DEFERRED);
    return this.set({ phase: LifecycleJobPhase.DEFERRED, deferredBy });
  }

  reschedule(): this {
    return this.transition(LifecycleJobPhase.SCHEDULED);
  }

  beginRunning(): this {
    return this.transition(LifecycleJobPhase.RUNNING);
  }

  awaitPhoneHome(deadline: Date): this {
    this.assertPhase(LifecycleJobPhase.AWAITING_PHONE_HOME);
    return this.set({ phase: LifecycleJobPhase.AWAITING_PHONE_HOME, phoneHomeDeadline: deadline });
  }

  complete(): this {
    return this.transition(LifecycleJobPhase.COMPLETED);
  }

  fail(error: string): this {
    this.assertPhase(LifecycleJobPhase.FAILED);
    return this.set({ phase: LifecycleJobPhase.FAILED, error });
  }

  abort(error: string): this {
    this.assertPhase(LifecycleJobPhase.ABORTED);
    return this.set({ phase: LifecycleJobPhase.ABORTED, error });
  }

  attachDeployment(deploymentId: string): this {
    return this.set({ deploymentId });
  }

  /** Zone a system job runs in; an actor job carries a request payload instead and reads null. */
  systemZoneId(): string | null {
    const parsed = SystemJobPayloadSchema.safeParse(this.data.payload);
    return parsed.success ? parsed.data.zoneId : null;
  }

  /** Saves only while the row is still in `from`, under a row lock; false leaves the row and this record's pending changes untouched. */
  async saveFromPhase(from: LifecycleJobPhase): Promise<boolean> {
    const { id } = this.data;
    return ActiveRecordRegistry.transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ phase: LifecycleJobPhase }[]>`
        SELECT phase FROM "LifecycleJob" WHERE id = ${id} FOR UPDATE
      `;
      if (rows[0]?.phase !== from) return false;
      await this.save({ tx });
      return true;
    });
  }

  static async claimTransition(
    jobId: string,
    from: LifecycleJobPhase,
    to: LifecycleJobPhase,
    error?: string,
  ): Promise<boolean> {
    // DEFERRED must record who holds the job, so only claimDeferral enters it
    if (to === LifecycleJobPhase.DEFERRED) {
      throw new Error(`claimTransition cannot enter DEFERRED for job ${jobId}: use claimDeferral`);
    }
    assertTransition(from, to);
    const { count } = await ActiveRecordRegistry.client.lifecycleJob.updateMany({
      where: { id: jobId, phase: from },
      data: {
        phase: to,
        ...(to === LifecycleJobPhase.DISPATCHED ? { dispatchedAt: new Date() } : {}),
        ...(error !== undefined ? { error } : {}),
      },
    });
    return count === 1;
  }

  static async claimDeferral(jobId: string, from: LifecycleJobPhase, deferredBy: string | null): Promise<boolean> {
    assertTransition(from, LifecycleJobPhase.DEFERRED);
    const { count } = await ActiveRecordRegistry.client.lifecycleJob.updateMany({
      where: { id: jobId, phase: from },
      data: { phase: LifecycleJobPhase.DEFERRED, deferredBy },
    });
    return count === 1;
  }

  static async findPageByTargetUnscoped(
    query: PaginationQuery,
    target: { deviceId?: string; deploymentId?: string; zoneId?: string; jobType?: JobType },
  ): Promise<PaginatedResult<LifecycleJob>> {
    return paginateQuery<LifecycleJob>(this._unscopedDelegate(), query, lifecycleJobPaginationConfig, {
      where: {
        ...(target.deviceId ? { deviceId: target.deviceId } : {}),
        ...(target.deploymentId ? { deploymentId: target.deploymentId } : {}),
        // a system job carries its zone in the payload, the field systemZoneId reads
        ...(target.zoneId ? { payload: { path: ['zoneId'], equals: target.zoneId } } : {}),
        ...(target.jobType ? { jobType: target.jobType } : {}),
      },
    });
  }

  private transition(to: LifecycleJobPhase): this {
    this.assertPhase(to);
    return this.set({ phase: to });
  }

  private assertPhase(to: LifecycleJobPhase): void {
    assertTransition(this.data.phase, to);
  }

  static async appendEvent(data: {
    jobId: string;
    sagaName: string;
    stepName: string;
    operation?: string | null;
    eventType: string;
    status: string;
    result?: Prisma.InputJsonValue;
    error?: string | null;
    attempt?: number;
    deadlineAt?: Date | null;
    warning?: LifecycleJobEventWarning | null;
    occurredAt: Date;
  }): Promise<void> {
    await ActiveRecordRegistry.client.lifecycleJobEvent.createMany({
      data: [
        {
          jobId: data.jobId,
          sagaName: data.sagaName,
          stepName: data.stepName,
          operation: data.operation ?? null,
          eventType: data.eventType,
          status: data.status,
          result: data.result,
          error: data.error ?? null,
          attempt: data.attempt ?? 0,
          deadlineAt: data.deadlineAt ?? null,
          warning: data.warning ?? undefined,
          occurredAt: data.occurredAt,
        },
      ],
      skipDuplicates: true,
    });
  }

  static async listEventsUnscoped(jobId: string, limit: number): Promise<LifecycleJobEvent[]> {
    return ActiveRecordRegistry.client.lifecycleJobEvent.findMany({
      where: { jobId },
      orderBy: [{ occurredAt: 'asc' }, { recordedAt: 'asc' }, { id: 'asc' }],
      take: limit,
    });
  }
}
