import { ActiveRecordRegistry } from '@repo/active-record';
import { JobType, LifecycleJobPhase, RequestSource } from '@repo/database';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LifecycleJobRecord } from '../lifecycle-job.record';
import { IllegalPhaseTransitionError } from '../lifecycle-state.machine';

function jobAt(phase: LifecycleJobPhase, jobType: JobType = JobType.Provision): LifecycleJobRecord {
  return LifecycleJobRecord.build({
    jobType,
    source: RequestSource.API,
    organizationId: 'org-1',
    payload: {},
    phase,
  });
}

describe('LifecycleJobRecord transitions', () => {
  it('authorize(): REQUESTED and SCHEDULED → AUTHORIZING; illegal elsewhere', () => {
    expect(jobAt(LifecycleJobPhase.REQUESTED).authorize().data.phase).toBe(LifecycleJobPhase.AUTHORIZING);
    expect(jobAt(LifecycleJobPhase.SCHEDULED).authorize().data.phase).toBe(LifecycleJobPhase.AUTHORIZING);
    expect(() => jobAt(LifecycleJobPhase.DISPATCHED).authorize()).toThrow(IllegalPhaseTransitionError);
  });

  it('schedule(at): REQUESTED → SCHEDULED and records the deadline; illegal elsewhere', () => {
    const at = new Date('2026-06-04T00:00:00Z');
    const job = jobAt(LifecycleJobPhase.REQUESTED).schedule(at);
    expect(job.data.phase).toBe(LifecycleJobPhase.SCHEDULED);
    expect(job.data.scheduledAt).toBe(at);
    expect(() => jobAt(LifecycleJobPhase.RUNNING).schedule(at)).toThrow(IllegalPhaseTransitionError);
  });

  it('reschedule(): retry edge from AUTHORIZING and DISPATCHED → SCHEDULED; illegal from RUNNING', () => {
    expect(jobAt(LifecycleJobPhase.AUTHORIZING).reschedule().data.phase).toBe(LifecycleJobPhase.SCHEDULED);
    expect(jobAt(LifecycleJobPhase.DISPATCHED).reschedule().data.phase).toBe(LifecycleJobPhase.SCHEDULED);
    expect(() => jobAt(LifecycleJobPhase.RUNNING).reschedule()).toThrow(IllegalPhaseTransitionError);
  });

  it('dispatch(): AUTHORIZING → DISPATCHED; illegal from REQUESTED', () => {
    expect(jobAt(LifecycleJobPhase.AUTHORIZING).dispatch().data.phase).toBe(LifecycleJobPhase.DISPATCHED);
    expect(() => jobAt(LifecycleJobPhase.REQUESTED).dispatch()).toThrow(IllegalPhaseTransitionError);
  });

  it('beginRunning(): DISPATCHED → RUNNING; not idempotent from RUNNING', () => {
    expect(jobAt(LifecycleJobPhase.DISPATCHED).beginRunning().data.phase).toBe(LifecycleJobPhase.RUNNING);
    expect(() => jobAt(LifecycleJobPhase.RUNNING).beginRunning()).toThrow(IllegalPhaseTransitionError);
  });

  it('awaitPhoneHome(deadline): RUNNING → AWAITING_PHONE_HOME and records the deadline', () => {
    const deadline = new Date('2026-06-04T01:00:00Z');
    const job = jobAt(LifecycleJobPhase.RUNNING).awaitPhoneHome(deadline);
    expect(job.data.phase).toBe(LifecycleJobPhase.AWAITING_PHONE_HOME);
    expect(job.data.phoneHomeDeadline).toBe(deadline);
    expect(() => jobAt(LifecycleJobPhase.DISPATCHED).awaitPhoneHome(deadline)).toThrow(IllegalPhaseTransitionError);
  });

  it('complete(): RUNNING and AWAITING_PHONE_HOME → COMPLETED; illegal from DISPATCHED', () => {
    expect(jobAt(LifecycleJobPhase.RUNNING).complete().data.phase).toBe(LifecycleJobPhase.COMPLETED);
    expect(jobAt(LifecycleJobPhase.AWAITING_PHONE_HOME).complete().data.phase).toBe(LifecycleJobPhase.COMPLETED);
    expect(() => jobAt(LifecycleJobPhase.DISPATCHED).complete()).toThrow(IllegalPhaseTransitionError);
  });

  it('fail(error): from RUNNING → FAILED and records the error; illegal from REQUESTED', () => {
    const job = jobAt(LifecycleJobPhase.RUNNING).fail('zone controller timeout');
    expect(job.data.phase).toBe(LifecycleJobPhase.FAILED);
    expect(job.data.error).toBe('zone controller timeout');
    expect(() => jobAt(LifecycleJobPhase.REQUESTED).fail('x')).toThrow(IllegalPhaseTransitionError);
  });

  it('abort(error): from REQUESTED/SCHEDULED/AUTHORIZING/DISPATCHED/RUNNING → ABORTED; illegal once settled', () => {
    for (const phase of [
      LifecycleJobPhase.REQUESTED,
      LifecycleJobPhase.SCHEDULED,
      LifecycleJobPhase.AUTHORIZING,
      LifecycleJobPhase.DISPATCHED,
      LifecycleJobPhase.RUNNING,
    ]) {
      const job = jobAt(phase).abort('card declined');
      expect(job.data.phase).toBe(LifecycleJobPhase.ABORTED);
      expect(job.data.error).toBe('card declined');
    }
    expect(() => jobAt(LifecycleJobPhase.AWAITING_PHONE_HOME).abort('x')).toThrow(IllegalPhaseTransitionError);
    expect(() => jobAt(LifecycleJobPhase.COMPLETED).abort('x')).toThrow(IllegalPhaseTransitionError);
  });
});

describe('LifecycleJobRecord.systemZoneId', () => {
  it('reads the zone a system job was started for', () => {
    const job = LifecycleJobRecord.build({
      jobType: JobType.Enrichment,
      phase: LifecycleJobPhase.DISPATCHED,
      deviceId: null,
      organizationId: null,
      source: RequestSource.SYSTEM,
      payload: { source: 'manual', zoneId: 'zone-1' },
    });

    expect(job.systemZoneId()).toBe('zone-1');
  });

  it('reads null for an actor job, whose payload carries a request instead', () => {
    expect(jobAt(LifecycleJobPhase.RUNNING).systemZoneId()).toBeNull();
    const job = LifecycleJobRecord.build({
      jobType: JobType.Provision,
      phase: LifecycleJobPhase.RUNNING,
      organizationId: 'org-1',
      source: RequestSource.UI,
      payload: { request: { zoneId: 'zone-1' } },
    });
    expect(job.systemZoneId()).toBeNull();
  });
});

describe('LifecycleJobRecord.appendEvent', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    ActiveRecordRegistry.configureForTest(null, null);
  });

  it('writes a LifecycleJobEvent through the raw client, skipping redelivered duplicates', async () => {
    const createMany = vi.fn().mockResolvedValue({ count: 1 });
    ActiveRecordRegistry.configureForTest({ lifecycleJobEvent: { createMany } }, null);

    const occurredAt = new Date('2026-06-04T02:00:00Z');
    await LifecycleJobRecord.appendEvent({
      jobId: 'job-1',
      sagaName: 'provision',
      stepName: 'prepare_storage',
      eventType: 'stage_changed',
      status: 'running',
      result: { ok: true },
      occurredAt,
    });

    expect(createMany).toHaveBeenCalledWith({
      data: [
        {
          jobId: 'job-1',
          sagaName: 'provision',
          stepName: 'prepare_storage',
          operation: null,
          eventType: 'stage_changed',
          status: 'running',
          result: { ok: true },
          error: null,
          attempt: 0,
          deadlineAt: null,
          warning: undefined,
          occurredAt,
        },
      ],
      skipDuplicates: true,
    });
  });

  it('stores the step deadline as a date and the warning as json', async () => {
    const createMany = vi.fn().mockResolvedValue({ count: 1 });
    ActiveRecordRegistry.configureForTest({ lifecycleJobEvent: { createMany } }, null);
    const deadlineAt = new Date('2026-06-04T02:03:00Z');

    await LifecycleJobRecord.appendEvent({
      jobId: 'job-1',
      sagaName: 'enrich_via_pxe',
      stepName: 'wait_for_dhcp_offer',
      eventType: 'stage_changed',
      status: 'running',
      deadlineAt,
      warning: { code: 'PXE-117', message: 'The kernel fell back to DHCP' },
      occurredAt: new Date('2026-06-04T02:00:00Z'),
    });

    expect(createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [
          expect.objectContaining({
            deadlineAt,
            warning: { code: 'PXE-117', message: 'The kernel fell back to DHCP' },
          }),
        ],
      }),
    );
  });
});

describe('LifecycleJobRecord.findPageByTargetUnscoped', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    ActiveRecordRegistry.configureForTest(null, null);
  });

  function mockLifecycleJobDelegate(rows: unknown[] = [], total = rows.length) {
    const findMany = vi.fn().mockResolvedValue(rows);
    const count = vi.fn().mockResolvedValue(total);
    ActiveRecordRegistry.configureForTest({ lifecycleJob: { findMany, count } }, null);
    return { findMany, count };
  }

  it('filters by deviceId and applies the createdAt-desc default sort', async () => {
    const { findMany, count } = mockLifecycleJobDelegate();

    await LifecycleJobRecord.findPageByTargetUnscoped({}, { deviceId: 'device-1' });

    expect(findMany).toHaveBeenCalledWith({
      where: { deviceId: 'device-1' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: 0,
      take: 20,
    });
    expect(count).toHaveBeenCalledWith({ where: { deviceId: 'device-1' } });
  });

  it('filters by deploymentId without a deviceId key', async () => {
    const { findMany, count } = mockLifecycleJobDelegate();

    await LifecycleJobRecord.findPageByTargetUnscoped({}, { deploymentId: 'dep-1' });

    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { deploymentId: 'dep-1' } }));
    expect(count).toHaveBeenCalledWith({ where: { deploymentId: 'dep-1' } });
  });

  it('filters a system job by the zone in its payload and by job type', async () => {
    const { findMany, count } = mockLifecycleJobDelegate();

    await LifecycleJobRecord.findPageByTargetUnscoped({}, { zoneId: 'zone-1', jobType: JobType.Enrichment });

    const where = { payload: { path: ['zoneId'], equals: 'zone-1' }, jobType: JobType.Enrichment };
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where }));
    expect(count).toHaveBeenCalledWith({ where });
  });

  it('combines deviceId and deploymentId filters and paginates', async () => {
    const { findMany, count } = mockLifecycleJobDelegate();

    await LifecycleJobRecord.findPageByTargetUnscoped(
      { page: 2, pageSize: 10 },
      { deviceId: 'device-1', deploymentId: 'dep-1' },
    );

    expect(findMany).toHaveBeenCalledWith({
      where: { deviceId: 'device-1', deploymentId: 'dep-1' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: 10,
      take: 10,
    });
    expect(count).toHaveBeenCalledWith({ where: { deviceId: 'device-1', deploymentId: 'dep-1' } });
  });

  it('keeps the target filter when a search term is present', async () => {
    const { findMany } = mockLifecycleJobDelegate();

    await LifecycleJobRecord.findPageByTargetUnscoped({ search: 'job-a' }, { deploymentId: 'dep-1' });

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          deploymentId: 'dep-1',
          AND: [{ OR: [{ id: { contains: 'job-a', mode: 'insensitive' } }] }],
        },
      }),
    );
  });

  it('returns the rows with pagination meta', async () => {
    const rows = [{ id: 'job-1' }, { id: 'job-2' }];
    mockLifecycleJobDelegate(rows, 5);

    const result = await LifecycleJobRecord.findPageByTargetUnscoped(
      { page: 2, pageSize: 2 },
      { deviceId: 'device-1' },
    );

    expect(result.data).toEqual(rows);
    expect(result.meta).toEqual({ page: 2, pageSize: 2, totalItems: 5, totalPages: 3 });
  });
});

describe('LifecycleJobRecord.claimTransition', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    ActiveRecordRegistry.configureForTest(null, null);
  });

  it('applies the phase-guarded write and reports the claim', async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    ActiveRecordRegistry.configureForTest({ lifecycleJob: { updateMany } }, null);

    await expect(
      LifecycleJobRecord.claimTransition('job-1', LifecycleJobPhase.DISPATCHED, LifecycleJobPhase.FAILED, 'stuck'),
    ).resolves.toBe(true);

    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'job-1', phase: LifecycleJobPhase.DISPATCHED },
      data: { phase: LifecycleJobPhase.FAILED, error: 'stuck' },
    });
  });

  it('omits the error column when no error is given (non-failure claims)', async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    ActiveRecordRegistry.configureForTest({ lifecycleJob: { updateMany } }, null);

    await LifecycleJobRecord.claimTransition('job-1', LifecycleJobPhase.SCHEDULED, LifecycleJobPhase.AUTHORIZING);

    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'job-1', phase: LifecycleJobPhase.SCHEDULED },
      data: { phase: LifecycleJobPhase.AUTHORIZING },
    });
  });

  it('returns false when the job moved on (no row matched the expected phase)', async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 0 });
    ActiveRecordRegistry.configureForTest({ lifecycleJob: { updateMany } }, null);

    await expect(
      LifecycleJobRecord.claimTransition('job-1', LifecycleJobPhase.RUNNING, LifecycleJobPhase.FAILED, 'stuck'),
    ).resolves.toBe(false);
  });

  it('rejects an illegal edge without writing', async () => {
    const updateMany = vi.fn();
    ActiveRecordRegistry.configureForTest({ lifecycleJob: { updateMany } }, null);

    await expect(
      LifecycleJobRecord.claimTransition('job-1', LifecycleJobPhase.REQUESTED, LifecycleJobPhase.FAILED, 'stuck'),
    ).rejects.toThrow(IllegalPhaseTransitionError);
    expect(updateMany).not.toHaveBeenCalled();
  });
});

describe('LifecycleJobRecord.saveFromPhase', () => {
  const persisted = (phase: LifecycleJobPhase): LifecycleJobRecord =>
    LifecycleJobRecord.fromRow({
      id: 'job-1',
      jobType: JobType.Provision,
      phase,
      payload: {},
      deviceId: null,
      deploymentId: null,
      organizationId: 'org-1',
      source: RequestSource.API,
      performedBy: null,
      scheduledAt: null,
      dispatchedAt: null,
      phoneHomeDeadline: null,
      linkedJobId: null,
      deferredBy: null,
      error: null,
      createdAt: new Date('2026-06-04T00:00:00Z'),
      updatedAt: new Date('2026-06-04T00:00:00Z'),
    });

  function configure(lockedPhase: LifecycleJobPhase) {
    const update = vi.fn((args: { data: { phase: LifecycleJobPhase } }) => ({
      ...persisted(args.data.phase).data,
    }));
    const tx = { $queryRaw: vi.fn().mockResolvedValue([{ phase: lockedPhase }]), lifecycleJob: { update } };
    const client = { $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)) };
    ActiveRecordRegistry.configureForTest(client, null);
    return { tx, update };
  }

  afterEach(() => {
    vi.restoreAllMocks();
    ActiveRecordRegistry.configureForTest(null, null);
  });

  it('saves inside the row lock while the row is still in the phase that was read', async () => {
    const { tx, update } = configure(LifecycleJobPhase.DISPATCHED);
    const job = persisted(LifecycleJobPhase.DISPATCHED).beginRunning();

    await expect(job.saveFromPhase(LifecycleJobPhase.DISPATCHED)).resolves.toBe(true);

    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    const [strings, ...values] = tx.$queryRaw.mock.calls[0];
    expect(strings.join('?')).toMatch(/FROM "LifecycleJob" WHERE id = \? FOR UPDATE/);
    expect(values).toEqual(['job-1']);
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { phase: LifecycleJobPhase.RUNNING } }),
    );
    expect(job.isDirty).toBe(false);
    expect(job.data.phase).toBe(LifecycleJobPhase.RUNNING);
  });

  it('writes nothing and keeps the pending change when the row left that phase', async () => {
    const { update } = configure(LifecycleJobPhase.AWAITING_PHONE_HOME);
    const job = persisted(LifecycleJobPhase.DISPATCHED).beginRunning();

    await expect(job.saveFromPhase(LifecycleJobPhase.DISPATCHED)).resolves.toBe(false);

    expect(update).not.toHaveBeenCalled();
    expect(job.isDirty).toBe(true);
  });

  it('writes nothing when the row no longer exists', async () => {
    const { tx, update } = configure(LifecycleJobPhase.RUNNING);
    tx.$queryRaw.mockResolvedValue([]);

    await expect(persisted(LifecycleJobPhase.DISPATCHED).beginRunning().saveFromPhase(LifecycleJobPhase.DISPATCHED)).resolves.toBe(false);
    expect(update).not.toHaveBeenCalled();
  });
});
