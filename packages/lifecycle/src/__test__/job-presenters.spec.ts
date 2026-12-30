import { JobType, LifecycleJobPhase, RequestSource, type LifecycleJob, type LifecycleJobEvent } from '@repo/database';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  readJobEvents,
  toCustomerJobEvent,
  toCustomerJobSummary,
  toLifecycleJobEvent,
  toLifecycleJobSummary,
} from '../job-presenters';
import { LifecycleJobRecord } from '../lifecycle-job.record';

const JOB = '44444444-4444-4444-4444-444444444444';

const jobRow = (overrides: Partial<LifecycleJob> = {}): LifecycleJob => ({
  id: JOB,
  jobType: JobType.Provision,
  phase: LifecycleJobPhase.RUNNING,
  payload: {},
  deviceId: 'device-1',
  deploymentId: null,
  organizationId: 'org-1',
  source: RequestSource.UI,
  performedBy: 'user-1',
  scheduledAt: null,
  dispatchedAt: null,
  phoneHomeDeadline: null,
  linkedJobId: null,
  deferredBy: null,
  error: null,
  createdAt: new Date('2026-08-28T10:00:00.000Z'),
  updatedAt: new Date('2026-08-28T10:05:00.000Z'),
  ...overrides,
});

const eventRow = (overrides: Partial<LifecycleJobEvent> = {}): LifecycleJobEvent => ({
  id: 'e-1',
  jobId: JOB,
  sagaName: 'provision',
  stepName: 'power_cycle',
  operation: 'Set the boot order',
  eventType: 'job_failed',
  status: 'failed',
  result: { password: 'x', ok: 1 },
  error: 'BMC did not answer',
  attempt: 1,
  deadlineAt: null,
  warning: null,
  occurredAt: new Date('2026-09-16T12:00:00.000Z'),
  recordedAt: new Date('2026-09-16T12:00:06.200Z'),
  ...overrides,
});

afterEach(() => vi.restoreAllMocks());

describe('toLifecycleJobSummary', () => {
  it('leaves completedAt null while the job is in flight', () => {
    expect(toLifecycleJobSummary(jobRow())).toEqual({
      id: JOB,
      jobType: JobType.Provision,
      phase: LifecycleJobPhase.RUNNING,
      deviceId: 'device-1',
      deploymentId: null,
      source: RequestSource.UI,
      performedBy: 'user-1',
      error: null,
      createdAt: '2026-08-28T10:00:00.000Z',
      completedAt: null,
    });
  });

  it('reports updatedAt as completedAt on the terminal phases', () => {
    const completed = toLifecycleJobSummary(jobRow({ phase: LifecycleJobPhase.COMPLETED }));
    const failed = toLifecycleJobSummary(jobRow({ phase: LifecycleJobPhase.FAILED, error: 'ipmi timeout' }));
    expect(completed.completedAt).toBe('2026-08-28T10:05:00.000Z');
    expect(failed).toMatchObject({ completedAt: '2026-08-28T10:05:00.000Z', error: 'ipmi timeout' });
  });

  it('marks a reboot that carries a rescue target, by the target direction', () => {
    const rescue = { deploymentId: 'dep-1', layerId: 'layer-rescue', priorLayerId: null };
    const enter = toLifecycleJobSummary(jobRow({ jobType: JobType.Reboot, payload: { rescue } }));
    const exit = toLifecycleJobSummary(
      jobRow({ jobType: JobType.Reboot, payload: { rescue: { ...rescue, layerId: null, priorLayerId: 'layer-rescue' } } }),
    );
    const plain = toLifecycleJobSummary(jobRow({ jobType: JobType.Reboot, payload: {} }));
    expect(enter.rescue).toBe('enter');
    expect(exit.rescue).toBe('exit');
    expect(plain.rescue).toBeUndefined();
  });
});

describe('toLifecycleJobEvent', () => {
  it('redacts secret-shaped result keys and serializes the timestamps', () => {
    expect(toLifecycleJobEvent(eventRow())).toEqual({
      id: 'e-1',
      sagaName: 'provision',
      stepName: 'power_cycle',
      operation: 'Set the boot order',
      eventType: 'job_failed',
      status: 'failed',
      result: { password: '***', ok: 1 },
      error: 'BMC did not answer',
      attempt: 1,
      deadlineAtMs: null,
      warning: null,
      occurredAt: '2026-09-16T12:00:00.000Z',
      recordedAt: '2026-09-16T12:00:06.200Z',
      origin: 'bridge',
    });
  });

  it('presents the step deadline in epoch milliseconds and the warning as recorded', () => {
    const event = toLifecycleJobEvent(
      eventRow({
        deadlineAt: new Date('2026-09-16T12:03:00.000Z'),
        warning: { code: 'PXE-117', message: 'The kernel fell back to DHCP' },
      }),
    );

    expect(event.deadlineAtMs).toBe(Date.parse('2026-09-16T12:03:00.000Z'));
    expect(event.warning).toEqual({ code: 'PXE-117', message: 'The kernel fell back to DHCP' });
  });

  it('presents a warning that is not a coded finding as none', () => {
    expect(toLifecycleJobEvent(eventRow({ warning: 'not-a-finding' })).warning).toBeNull();
    expect(toLifecycleJobEvent(eventRow({ warning: { code: 'PXE-117' } })).warning).toBeNull();
  });

  it('marks the hub-stamped event types as hub origin', () => {
    const origins = ['phone_home', 'power_watchdog', 'stuck_sweep', 'plan_cancel', 'job_completed'].map(
      (eventType) => toLifecycleJobEvent(eventRow({ eventType })).origin,
    );
    expect(origins).toEqual(['hub', 'hub', 'hub', 'hub', 'bridge']);
  });
});

describe('toCustomerJobSummary', () => {
  it('nulls the failure text and the requesting user and keeps every other field', () => {
    const summary = toLifecycleJobSummary(
      jobRow({ phase: LifecycleJobPhase.FAILED, error: 'bridge reported failure', performedBy: 'user-1' }),
    );

    expect(toCustomerJobSummary(summary)).toEqual({
      id: JOB,
      jobType: JobType.Provision,
      phase: LifecycleJobPhase.FAILED,
      deviceId: 'device-1',
      deploymentId: null,
      source: RequestSource.UI,
      performedBy: null,
      error: null,
      createdAt: '2026-08-28T10:00:00.000Z',
      completedAt: '2026-08-28T10:05:00.000Z',
    });
  });
});

describe('toCustomerJobEvent', () => {
  it('nulls the step result, the zone controller error and the warning and keeps the attempt, deadline, origin and both clocks', () => {
    const event = toLifecycleJobEvent(
      eventRow({
        result: { wwn: '0x5000' },
        error: 'IPMI ping failed - IP 10.40.0.17',
        attempt: 2,
        deadlineAt: new Date('2026-09-16T12:03:00.000Z'),
        warning: { code: 'PXE-117', message: 'The kernel fell back to DHCP on 10.40.0.0/24' },
      }),
    );

    expect(toCustomerJobEvent(event)).toEqual({
      id: 'e-1',
      sagaName: 'provision',
      stepName: 'power_cycle',
      operation: 'Set the boot order',
      eventType: 'job_failed',
      status: 'failed',
      result: null,
      error: null,
      attempt: 2,
      deadlineAtMs: Date.parse('2026-09-16T12:03:00.000Z'),
      warning: null,
      occurredAt: '2026-09-16T12:00:00.000Z',
      recordedAt: '2026-09-16T12:00:06.200Z',
      origin: 'bridge',
    });
  });
});

describe('toCustomerJobEvent for the plan manifest row', () => {
  const manifest = { steps: [{ step_name: 'power_off', operation: 'Power off server', group: 'power_cycle' }] };
  const planEvent = (result: LifecycleJobEvent['result'], status = 'running') =>
    toLifecycleJobEvent(
      eventRow({
        stepName: '__plan__',
        operation: null,
        eventType: 'stage_changed',
        status,
        result,
        error: null,
        attempt: 0,
      }),
    );

  it('keeps the parsed manifest and drops keys it does not declare', () => {
    expect(toCustomerJobEvent(planEvent({ ...manifest, bmc_ip: '10.40.0.17' })).result).toEqual(manifest);
  });

  it('nulls a plan row result that is not a manifest, and the failed plan row result', () => {
    expect(toCustomerJobEvent(planEvent({ wwn: '0x5000' })).result).toBeNull();
    expect(toCustomerJobEvent(planEvent(manifest, 'failed')).result).toBeNull();
  });
});

describe('readJobEvents', () => {
  it('reads one past the cap and reports truncation', async () => {
    const rows = Array.from({ length: 4 }, (_, i) => eventRow({ id: `e-${i}` }));
    const list = vi.spyOn(LifecycleJobRecord, 'listEventsUnscoped').mockResolvedValue(rows);

    const page = await readJobEvents(JOB, 3);

    expect(list).toHaveBeenCalledWith(JOB, 4);
    expect(page.truncated).toBe(true);
    expect(page.events.map((event) => event.id)).toEqual(['e-0', 'e-1', 'e-2']);
  });

  it('returns every presented event when the job stays within the cap', async () => {
    vi.spyOn(LifecycleJobRecord, 'listEventsUnscoped').mockResolvedValue([
      eventRow(),
      eventRow({ id: 'e-2', eventType: 'phone_home' }),
    ]);

    const page = await readJobEvents(JOB, 3);

    expect(page.truncated).toBe(false);
    expect(page.events.map((event) => [event.id, event.origin])).toEqual([
      ['e-1', 'bridge'],
      ['e-2', 'hub'],
    ]);
  });
});
