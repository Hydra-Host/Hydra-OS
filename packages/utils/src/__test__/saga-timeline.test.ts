import { describe, expect, it } from 'vitest';
import {
  aggregateStatus,
  foldSagaTimeline,
  type SagaJobState,
  type TimelineEvent,
  type TimelineStatus,
  type TimelineStep,
} from '../saga-timeline';
import type { SagaPlanManifest } from '../step-groups';

const at = (seconds: number) => new Date(Date.UTC(2026, 9, 3, 12, 0, seconds)).toISOString();

const event = (over: Partial<TimelineEvent> = {}): TimelineEvent => ({
  sagaName: 'enrich_via_pxe',
  stepName: 'power_off',
  operation: null,
  eventType: 'stage_changed',
  status: 'complete',
  result: null,
  error: null,
  attempt: 0,
  occurredAt: at(0),
  recordedAt: at(0),
  origin: 'bridge',
  deadlineAtMs: null,
  ...over,
});

const ran = (
  stepName: string,
  start: number,
  end: number,
  { status = 'complete', ...over }: Partial<TimelineEvent> = {},
) => [
  event({ ...over, stepName, status: 'running', occurredAt: at(start), recordedAt: at(start) }),
  event({ ...over, stepName, status, occurredAt: at(end), recordedAt: at(end) }),
];

const readManifest = (result: unknown): SagaPlanManifest | null =>
  typeof result === 'object' && result !== null && 'steps' in result && Array.isArray(result.steps)
    ? { steps: result.steps }
    : null;

const plan = (...steps: Array<[string, string | null]>) =>
  event({
    stepName: '__plan__',
    status: 'running',
    result: { steps: steps.map(([step_name, group]) => ({ step_name, operation: null, group })) },
  });

const fold = (events: TimelineEvent[], jobState: SagaJobState = 'open') =>
  foldSagaTimeline(events, { jobState, readManifest });

describe('foldSagaTimeline', () => {
  it('keeps a run without a manifest flat in first-seen order', () => {
    const { runs } = fold([...ran('power_off', 0, 2), ...ran('power_on', 3, 4)], 'completed');
    expect(runs).toHaveLength(1);
    expect(runs[0]?.planned).toBe(false);
    expect(runs[0]?.groups.map((group) => group.id)).toEqual([null]);
    expect(runs[0]?.steps.map((step) => [step.stepName, step.status, step.latest?.durationMs])).toEqual([
      ['power_off', 'complete', 2000],
      ['power_on', 'complete', 1000],
    ]);
    expect(runs[0]?.status).toBe('complete');
  });

  it('orders a planned run by the manifest and shows the steps still to come', () => {
    const { runs } = fold([
      plan(['power_off', 'power_cycle'], ['wait_for_dhcp_offer', 'network_boot']),
      ...ran('power_off', 1, 2),
    ]);
    const run = runs[0];
    expect(run?.planned).toBe(true);
    expect(run?.groups.map((group) => [group.id, group.status, group.doneCount])).toEqual([
      ['power_cycle', 'complete', 1],
      ['network_boot', 'upcoming', 0],
    ]);
    expect(run?.steps[1]).toMatchObject({ stepName: 'wait_for_dhcp_offer', status: 'upcoming', budgetMs: 300_000 });
    expect(run?.status).toBe('running');
  });

  it('reads the steps an ended job never reached as not run', () => {
    const { runs } = fold(
      [
        plan(['power_off', 'power_cycle'], ['power_on', 'power_cycle']),
        ...ran('power_off', 1, 2, { status: 'failed' }),
      ],
      'ended',
    );
    expect(runs[0]?.steps.map((step) => step.status)).toEqual(['failed', 'not_run']);
    expect(runs[0]?.status).toBe('failed');
  });

  it('turns the running step of an ended job into stopped', () => {
    const events = [
      plan(['wait_for_ipxe_chain', 'network_boot']),
      event({ stepName: 'wait_for_ipxe_chain', status: 'running', occurredAt: at(5) }),
    ];
    const ended = fold(events, 'ended');
    expect(ended.runs[0]?.steps[0]?.status).toBe('stopped');
    expect(ended.runs[0]?.stopped?.stepName).toBe('wait_for_ipxe_chain');
    expect(ended.runs[0]?.status).toBe('stopped');
    expect(ended.runs[0]?.endedAt).toBe(at(5));
    expect(ended.hasRunning).toBe(false);
    const completed = fold(events, 'completed');
    expect(completed.runs[0]?.steps[0]?.status).toBe('running');
    expect(completed.hasRunning).toBe(true);
  });

  it('takes a running budget from the deadline the zctrl published', () => {
    const deadline = Date.parse(at(10)) + 240_000;
    const { runs } = fold([
      event({ stepName: 'wait_for_ipxe_chain', status: 'running', occurredAt: at(10) }),
      event({ stepName: 'wait_for_ipxe_chain', status: 'running', occurredAt: at(11), deadlineAtMs: deadline }),
    ]);
    expect(runs[0]?.steps[0]?.latest).toMatchObject({ startedAt: at(10), deadlineAtMs: deadline, budgetMs: 240_000 });
    expect(runs[0]?.running?.stepName).toBe('wait_for_ipxe_chain');
  });

  it('folds a rewind into the failed step as a second attempt and marks the re-run step', () => {
    const { runs } = fold(
      [
        ...ran('power_off', 0, 1),
        ...ran('verify_power_off', 2, 3, { status: 'failed', error: 'still on' }),
        ...ran('power_off', 4, 5),
        ...ran('verify_power_off', 6, 7, { attempt: 1 }),
      ],
      'completed',
    );
    expect(runs).toHaveLength(1);
    const [powerOff, verify] = runs[0]?.steps ?? [];
    expect(powerOff?.executions.map((execution) => execution.status)).toEqual(['complete', 'complete']);
    expect(powerOff?.attemptCount).toBe(1);
    expect(verify?.executions.map((execution) => [execution.attempt, execution.status, execution.error])).toEqual([
      [0, 'retried', 'still on'],
      [1, 'complete', null],
    ]);
    expect(verify?.attemptCount).toBe(2);
    expect(verify?.status).toBe('complete');
    expect(runs[0]?.status).toBe('complete');
  });

  it('waits for the retry of a failed step while the zctrl rewinds past it', () => {
    const events = [
      plan(['power_off', 'power_cycle'], ['verify_power_off', 'power_cycle']),
      ...ran('power_off', 1, 2),
      ...ran('verify_power_off', 3, 4, { status: 'failed', error: 'still on' }),
      event({ stepName: 'power_off', status: 'running', occurredAt: at(5), recordedAt: at(5) }),
    ];
    const open = fold(events).runs[0];
    expect(open?.steps.map((step) => [step.stepName, step.status])).toEqual([
      ['power_off', 'running'],
      ['verify_power_off', 'upcoming'],
    ]);
    expect(open?.steps[1]?.latest).toMatchObject({ status: 'retried', error: 'still on' });
    expect(open?.failed).toBeNull();
    expect(open?.running?.stepName).toBe('power_off');
    expect(open?.groups[0]?.status).toBe('running');
    expect(open?.status).toBe('running');
    const ended = fold(events, 'ended').runs[0];
    expect(ended?.steps.map((step) => step.status)).toEqual(['stopped', 'not_run']);
    expect(ended?.status).toBe('stopped');
  });

  it('keeps a failed step as the failure when nothing ran after it', () => {
    const { runs } = fold([
      plan(['power_off', 'power_cycle'], ['verify_power_off', 'power_cycle']),
      ...ran('power_off', 1, 2),
      ...ran('verify_power_off', 3, 4, { status: 'failed' }),
    ]);
    expect(runs[0]?.failed?.stepName).toBe('verify_power_off');
    expect(runs[0]?.status).toBe('failed');
  });

  it('reads a group the job left partway as stopped', () => {
    const { runs } = fold(
      [plan(['power_off', 'power_cycle'], ['power_on', 'power_cycle']), ...ran('power_off', 1, 2)],
      'ended',
    );
    expect(runs[0]?.groups.map((group) => [group.status, group.doneCount])).toEqual([['stopped', 1]]);
    expect(runs[0]?.status).toBe('stopped');
  });

  it('keeps an instant step whose terminal row lands before its running row as one execution', () => {
    const { runs } = fold([
      event({ stepName: 'resolve_pxe_macs', status: 'complete', occurredAt: at(3) }),
      event({ stepName: 'resolve_pxe_macs', status: 'running', occurredAt: at(3) }),
    ]);
    expect(runs[0]?.steps[0]?.executions).toHaveLength(1);
    expect(runs[0]?.steps[0]?.status).toBe('complete');
  });

  it('files the hub phone-home row under check-in after the plan', () => {
    const { runs } = fold([
      plan(['provision_complete', 'finish']),
      ...ran('provision_complete', 1, 2),
      event({ sagaName: 'phone_home', stepName: 'phone_home', origin: 'hub', status: 'running', occurredAt: at(3) }),
    ]);
    expect(runs[0]?.groups.map((group) => [group.id, group.steps.map((step) => step.stepName)])).toEqual([
      ['finish', ['provision_complete']],
      ['check_in', ['phone_home']],
    ]);
  });

  it('places another unlisted row after the last listed step that started before it', () => {
    const { runs } = fold([
      plan(['power_off', 'power_cycle'], ['wait_for_dhcp_offer', 'network_boot']),
      ...ran('power_off', 1, 2),
      event({ sagaName: 'stuck_sweep', stepName: 'stuck_sweep', origin: 'hub', status: 'failed', occurredAt: at(3) }),
    ]);
    expect(runs[0]?.steps.map((step) => [step.stepName, step.groupId])).toEqual([
      ['power_off', 'power_cycle'],
      ['stuck_sweep', 'power_cycle'],
      ['wait_for_dhcp_offer', 'network_boot'],
    ]);
  });

  it('falls back to a flat run when the plan row does not read as a manifest', () => {
    const { runs } = fold([
      event({ stepName: '__plan__', status: 'running', result: { steps: 'x' } }),
      ...ran('power_off', 1, 2),
    ]);
    expect(runs[0]?.planned).toBe(false);
    expect(runs[0]?.steps.map((step) => step.stepName)).toEqual(['power_off']);
  });

  it('fails a run on a failed outcome row with no failed step', () => {
    const { runs } = fold(
      [
        ...ran('power_off', 1, 2),
        event({ stepName: '__plan__', status: 'failed', error: 'lock wait exceeded', occurredAt: at(3) }),
      ],
      'ended',
    );
    expect(runs[0]?.status).toBe('failed');
    expect(runs[0]?.failed).toBeNull();
    expect(runs[0]?.outcome?.error).toBe('lock wait exceeded');
  });

  it('reads a blocked row as waiting and keeps polling for it', () => {
    const timeline = fold([event({ stepName: 'lock_wait', status: 'blocked' })]);
    expect(timeline.runs[0]?.steps[0]?.status).toBe('waiting');
    expect(timeline.hasRunning).toBe(true);
  });

  it('never emits skipped itself', () => {
    const { runs } = fold([plan(['power_off', 'power_cycle'], ['power_on', 'power_cycle']), ...ran('power_off', 1, 2)]);
    expect(runs[0]?.steps.map((step) => step.status)).toEqual(['complete', 'upcoming']);
  });
});

describe('aggregateStatus', () => {
  const step = (status: TimelineStatus, stepName: string = status): TimelineStep => ({
    key: `saga:${stepName}`,
    sagaName: 'saga',
    stepName,
    operation: null,
    origin: 'bridge',
    groupId: null,
    status,
    executions: [],
    latest: null,
    attemptCount: 0,
    budgetMs: null,
  });
  const of = (...statuses: TimelineStatus[]) =>
    aggregateStatus(statuses.map((status, index) => step(status, `s${index}`)));

  it('reads a group of skipped steps as skipped, and skipped beside done as done', () => {
    expect(of('skipped')).toBe('skipped');
    expect(of('skipped', 'skipped')).toBe('skipped');
    expect(of('skipped', 'complete')).toBe('complete');
    expect(of('complete', 'skipped', 'complete')).toBe('complete');
  });

  it('lets the live and the broken statuses outrank a skip', () => {
    expect(of('skipped', 'running')).toBe('running');
    expect(of('skipped', 'waiting')).toBe('running');
    expect(of('skipped', 'upcoming')).toBe('running');
    expect(of('skipped', 'failed')).toBe('failed');
    expect(of('skipped', 'stopped')).toBe('stopped');
    expect(of('skipped', 'not_run')).toBe('stopped');
  });

  it('keeps its rules for the statuses the fold emits', () => {
    expect(of('upcoming', 'upcoming')).toBe('upcoming');
    expect(of('not_run', 'not_run')).toBe('not_run');
    expect(of('complete', 'not_run')).toBe('stopped');
    expect(of('complete', 'upcoming')).toBe('running');
    expect(of('complete', 'complete')).toBe('complete');
  });
});
