import type { BootReadinessFinding, LifecycleJobEvent, LifecycleJobSummary } from '@repo/api-client';
import { ENRICH_CLIENT_TIMEOUT_MS, SAGA_PLAN_STEP_NAME } from '@repo/utils';
import { describe, expect, it } from 'vitest';

import {
  attemptState,
  jobFromEvents,
  NO_DISCOVERY_DATA_MESSAGE,
  stepDeadlineAtMs,
  STOPPED_MESSAGE,
  UNREADABLE_POLLS_FOR_UNKNOWN,
  waitStepReason,
  type AttemptStateInput,
} from '../onboarding-attempt';

const JOB_ID = '9f2c0000-0000-4000-8000-000000000001';
const STARTED_AT = '2026-09-22T14:02:00.000Z';
const STARTED_MS = Date.parse(STARTED_AT);
const NOW = STARTED_MS + 60_000;
const DEADLINE_MS = STARTED_MS + 180_000;

const job = (over: Partial<LifecycleJobSummary> = {}): LifecycleJobSummary => ({
  id: JOB_ID,
  jobType: 'Enrichment',
  phase: 'RUNNING',
  deviceId: null,
  deploymentId: null,
  source: 'manual',
  performedBy: null,
  error: null,
  createdAt: STARTED_AT,
  completedAt: null,
  ...over,
});

const event = (over: Partial<LifecycleJobEvent> = {}): LifecycleJobEvent => ({
  id: 'e-1',
  sagaName: 'enrich_via_pxe',
  stepName: 'wait_for_dhcp_offer',
  operation: 'Wait for a DHCP request',
  eventType: 'job_started',
  status: 'running',
  result: null,
  error: null,
  attempt: 0,
  deadlineAtMs: null,
  warning: null,
  occurredAt: '2026-09-22T14:02:30.000Z',
  recordedAt: '2026-09-22T14:02:30.000Z',
  origin: 'bridge',
  ...over,
});

const finding = (over: Partial<BootReadinessFinding> = {}): BootReadinessFinding => ({
  code: 'PXE-104',
  severity: 'error',
  message: 'Prefix 10.99.1.0/24 allows 3 MACs; 3c:ec:ef:aa:bb:cc is not one of them.',
  source: 'hub-prefix',
  prefixId: '33333333-3333-4333-8333-333333333333',
  ...over,
});

const input = (over: Partial<AttemptStateInput> = {}): AttemptStateInput => ({
  job: job(),
  events: [],
  findings: [],
  now: NOW,
  enriched: null,
  ...over,
});

const waiting = [event({ deadlineAtMs: DEADLINE_MS })];

const zoneNoSubnet = finding({ code: 'PXE-102', message: 'No DHCP subnet is built for this segment' });

describe('attemptState', () => {
  it('starts before the first poll lists the job', () => {
    expect(attemptState(input({ job: null }))).toEqual({ kind: 'starting' });
  });

  it('starts while a step runs without a deadline', () => {
    expect(attemptState(input({ events: [event()] }))).toEqual({ kind: 'starting' });
  });

  it('waits on the running step and counts down from its published deadline', () => {
    expect(attemptState(input({ events: waiting }))).toEqual({
      kind: 'waiting',
      startedAt: Date.parse('2026-09-22T14:02:30.000Z'),
      deadlineAt: DEADLINE_MS,
      step: 'wait_for_dhcp_offer',
      operation: 'Wait for a DHCP request',
    });
  });

  it('takes the deadline from the later running notification', () => {
    const events = [event(), event({ id: 'e-2', deadlineAtMs: DEADLINE_MS, occurredAt: '2026-09-22T14:02:31.000Z' })];
    const state = attemptState(input({ events }));
    expect(state.kind).toBe('waiting');
    expect(state.kind === 'waiting' && state.deadlineAt).toBe(DEADLINE_MS);
  });

  it('keeps the step name when the running step carries no operation label', () => {
    const state = attemptState(input({ events: [event({ operation: null, deadlineAtMs: DEADLINE_MS })] }));
    expect(state).toMatchObject({ kind: 'waiting', operation: null, step: 'wait_for_dhcp_offer' });
  });

  it('succeeds with no warning when the job completed and the facts are present', () => {
    const state = attemptState(
      input({
        job: job({ phase: 'COMPLETED', completedAt: '2026-09-22T14:06:00.000Z' }),
        events: [event({ status: 'complete', eventType: 'job_completed' })],
        enriched: true,
      }),
    );
    expect(state).toEqual({ kind: 'succeeded', warning: null });
  });

  it('carries the warning the live-contact step attached to a completed job', () => {
    const state = attemptState(
      input({
        job: job({ phase: 'COMPLETED', completedAt: '2026-09-22T14:06:00.000Z' }),
        events: [
          event({ status: 'complete' }),
          event({
            id: 'e-2',
            stepName: 'wait_for_live_contact',
            operation: 'Wait for the live OS to reach the zone controller',
            status: 'complete',
            warning: { code: 'PXE-117', message: 'The live OS booted with a DHCP fallback on a prefix with no DHCP.' },
          }),
        ],
        enriched: true,
      }),
    );
    expect(state).toEqual({
      kind: 'succeeded',
      warning: { code: 'PXE-117', message: 'The live OS booted with a DHCP fallback on a prefix with no DHCP.' },
    });
  });

  it('succeeds with no boot warning when a redfish step attached a bmc identity code', () => {
    const state = attemptState(
      input({
        job: job({ phase: 'COMPLETED', completedAt: '2026-09-22T14:06:00.000Z' }),
        events: [
          event({
            stepName: 'redfish_reliable_boot',
            operation: 'Prep system for reliable PXE boot via Redfish',
            status: 'complete',
            warning: { code: 'noRuleMatched', message: 'redfish identity unresolved' },
          }),
        ],
        enriched: true,
      }),
    );
    expect(state).toEqual({ kind: 'succeeded', warning: null });
  });

  it('reads a completed job with no discovery facts as unknown, never as enriched', () => {
    const state = attemptState(
      input({ job: job({ phase: 'COMPLETED', completedAt: '2026-09-22T14:06:00.000Z' }), enriched: false }),
    );
    expect(state).toEqual({ kind: 'unknown', message: NO_DISCOVERY_DATA_MESSAGE, stillRunning: false });
  });

  it('succeeds when the caller cannot tell whether the facts arrived', () => {
    const state = attemptState(
      input({ job: job({ phase: 'COMPLETED', completedAt: '2026-09-22T14:06:00.000Z' }), enriched: null }),
    );
    expect(state).toEqual({ kind: 'succeeded', warning: null });
  });

  it('names the decided code and detail from the failed step result', () => {
    const state = attemptState(
      input({
        job: job({ phase: 'FAILED', completedAt: '2026-09-22T14:02:49.000Z', error: 'PXE-110: refused' }),
        events: [
          event({
            status: 'failed',
            eventType: 'job_failed',
            error: 'PXE-110 (chain): the zone controller refused the request',
            result: {
              reason: {
                code: 'PXE-110',
                stage: 'chain',
                detail: 'The zone controller heard 3c:ec:ef:aa:bb:cc and refused it.',
              },
            },
          }),
        ],
        findings: [finding()],
      }),
    );
    expect(state).toEqual({
      kind: 'failed',
      code: 'PXE-110',
      message: 'The zone controller heard 3c:ec:ef:aa:bb:cc and refused it.',
    });
  });

  it('reads a decided PXE-116 as giving up', () => {
    const state = attemptState(
      input({
        job: job({ phase: 'FAILED', completedAt: '2026-09-22T14:05:00.000Z' }),
        events: [
          event({
            stepName: 'wait_for_ipxe_chain',
            status: 'failed',
            result: { reason: { code: 'PXE-116', stage: 'chain', detail: 'iPXE gave up fetching the image.' } },
          }),
        ],
      }),
    );
    expect(state).toEqual({ kind: 'gaveUp', message: 'iPXE gave up fetching the image.' });
  });

  it('falls back to the first blocking finding when the failed step names no reason', () => {
    const state = attemptState(
      input({
        job: job({ phase: 'FAILED', completedAt: '2026-09-22T14:05:00.000Z' }),
        events: [event({ status: 'failed', error: 'no DHCP request in 180 s' })],
        findings: [finding({ code: 'PXE-111', severity: 'warn', source: 'boot-trail', prefixId: null }), finding()],
      }),
    );
    expect(state).toEqual({ kind: 'failed', code: 'PXE-104', message: finding().message });
  });

  it('keeps the zone finding out of a validate_ipmi failure', () => {
    const state = attemptState(
      input({
        job: job({ phase: 'FAILED', completedAt: '2026-09-22T14:02:20.000Z', error: 'validate_ipmi failed' }),
        events: [
          event({
            stepName: 'validate_ipmi',
            operation: 'Validate IPMI credentials',
            status: 'failed',
            eventType: 'job_failed',
            error: 'IPMI authentication failed for 10.99.0.21',
          }),
        ],
        findings: [zoneNoSubnet],
      }),
    );
    expect(state).toEqual({
      kind: 'failed',
      code: null,
      message: 'Validate IPMI credentials: IPMI authentication failed for 10.99.0.21',
    });
  });

  it('reads the job error when a failure has no step event', () => {
    const state = attemptState(
      input({
        job: job({
          phase: 'FAILED',
          completedAt: '2026-09-22T14:02:10.000Z',
          error: 'The zone controller could not reach the BMC',
        }),
        findings: [zoneNoSubnet],
      }),
    );
    expect(state).toEqual({ kind: 'failed', code: null, message: 'The zone controller could not reach the BMC' });
  });

  it('names the failed step beside the error when nothing decided the cause', () => {
    const state = attemptState(
      input({
        job: job({ phase: 'FAILED', completedAt: '2026-09-22T14:05:00.000Z' }),
        events: [event({ status: 'failed', error: 'no DHCP request in 180 s' })],
      }),
    );
    expect(state).toEqual({ kind: 'failed', code: null, message: 'Wait for a DHCP request: no DHCP request in 180 s' });
  });

  it('reads an operator cancel as stopped without a zone finding code', () => {
    const state = attemptState(
      input({
        job: job({ phase: 'ABORTED', completedAt: '2026-09-22T14:02:40.000Z', error: 'Cancelled by operator' }),
        events: waiting,
        findings: [zoneNoSubnet],
      }),
    );
    expect(state).toEqual({ kind: 'stopped', message: 'Cancelled by operator' });
  });

  it('says the enrich stopped when the abort recorded no reason', () => {
    const state = attemptState(
      input({ job: job({ phase: 'ABORTED', completedAt: '2026-09-22T14:02:40.000Z' }), findings: [zoneNoSubnet] }),
    );
    expect(state).toEqual({ kind: 'stopped', message: STOPPED_MESSAGE });
  });

  it('keeps a terminal status that arrived after the client deadline', () => {
    const late = STARTED_MS + ENRICH_CLIENT_TIMEOUT_MS + 5 * 60_000;
    const state = attemptState(
      input({
        job: job({ phase: 'COMPLETED', completedAt: new Date(late - 1000).toISOString() }),
        now: late,
        enriched: true,
      }),
    );
    expect(state).toEqual({ kind: 'succeeded', warning: null });
  });

  it('stops trusting a job still running past the client deadline', () => {
    const state = attemptState(input({ events: waiting, now: STARTED_MS + ENRICH_CLIENT_TIMEOUT_MS + 1 }));
    expect(state).toEqual({
      kind: 'unknown',
      message: 'No result 18m 0s after the attempt started',
      stillRunning: true,
    });
  });

  it('ignores a single unreadable poll', () => {
    expect(attemptState(input({ events: waiting, unreadablePolls: 1 }))).toEqual(
      attemptState(input({ events: waiting })),
    );
    expect(attemptState(input({ events: waiting, unreadablePolls: UNREADABLE_POLLS_FOR_UNKNOWN - 1 })).kind).toBe(
      'waiting',
    );
  });

  it('turns unknown after three unreadable polls and says whether the job still ran', () => {
    expect(attemptState(input({ events: waiting, unreadablePolls: 3 }))).toEqual({
      kind: 'unknown',
      message: 'Status unreadable for 3 polls',
      stillRunning: true,
    });
    expect(
      attemptState(
        input({ job: job({ phase: 'FAILED', completedAt: '2026-09-22T14:05:00.000Z' }), unreadablePolls: 4 }),
      ),
    ).toEqual({ kind: 'unknown', message: 'Status unreadable for 4 polls', stillRunning: false });
  });
});

describe('jobFromEvents', () => {
  it('has no summary without events', () => {
    expect(jobFromEvents(JOB_ID, [])).toBeNull();
  });

  it('reads a running job from its earliest event', () => {
    const events = [event({ id: 'e-2', occurredAt: '2026-09-22T14:02:31.000Z' }), event()];
    expect(jobFromEvents(JOB_ID, events)).toEqual({
      id: JOB_ID,
      jobType: 'Enrichment',
      phase: 'RUNNING',
      deviceId: null,
      deploymentId: null,
      source: 'SYSTEM',
      performedBy: null,
      error: null,
      createdAt: '2026-09-22T14:02:30.000Z',
      completedAt: null,
    });
  });

  it('completes the job on the completion row', () => {
    const done = event({
      id: 'e-2',
      stepName: '(saga)',
      eventType: 'job_completed',
      status: 'complete',
      occurredAt: '2026-09-22T14:06:00.000Z',
    });
    expect(jobFromEvents(JOB_ID, [event(), done])).toMatchObject({
      phase: 'COMPLETED',
      completedAt: '2026-09-22T14:06:00.000Z',
      error: null,
    });
  });

  it('keeps the job running through a step failure the saga may still retry', () => {
    const failed = event({
      id: 'e-2',
      status: 'failed',
      eventType: 'job_failed',
      error: 'PXE-110 (chain): refused',
      occurredAt: '2026-09-22T14:02:49.000Z',
    });
    expect(jobFromEvents(JOB_ID, [event(), failed])).toMatchObject({ phase: 'RUNNING', completedAt: null });
  });

  it('fails the job with the plan-level failed event error, and on a completion row that did not complete', () => {
    const failed = event({
      id: 'e-2',
      status: 'failed',
      eventType: 'job_failed',
      error: 'PXE-110 (chain): refused',
      occurredAt: '2026-09-22T14:02:49.000Z',
    });
    const planFailed = event({
      id: 'e-3',
      stepName: SAGA_PLAN_STEP_NAME,
      status: 'failed',
      eventType: 'job_failed',
      error: 'PXE-110 (chain): refused',
      occurredAt: '2026-09-22T14:02:50.000Z',
    });
    expect(jobFromEvents(JOB_ID, [event(), failed, planFailed])).toMatchObject({
      phase: 'FAILED',
      completedAt: '2026-09-22T14:02:50.000Z',
      error: 'PXE-110 (chain): refused',
    });
    const abandoned = event({
      stepName: '(saga)',
      eventType: 'job_completed',
      status: 'failed',
      error: 'disk not found',
    });
    expect(jobFromEvents(JOB_ID, [abandoned])).toMatchObject({ phase: 'FAILED', error: 'disk not found' });
  });
});

describe('waitStepReason', () => {
  it('reads the decided reason from a step result', () => {
    expect(waitStepReason({ reason: { code: 'PXE-117', stage: 'network', detail: 'no usable network' } })).toEqual({
      code: 'PXE-117',
      stage: 'network',
      detail: 'no usable network',
    });
  });

  it('rejects a code outside the registry and a result with no reason', () => {
    expect(waitStepReason({ reason: { code: 'PXE-999', stage: null, detail: 'x' } })).toBeNull();
    expect(waitStepReason({ os_ready: false })).toBeNull();
    expect(waitStepReason(null)).toBeNull();
  });
});

describe('stepDeadlineAtMs', () => {
  it('returns the last deadline published for that step and attempt only', () => {
    const events = [
      event({ deadlineAtMs: DEADLINE_MS - 1 }),
      event({ id: 'e-2', deadlineAtMs: DEADLINE_MS }),
      event({ id: 'e-3', attempt: 1, deadlineAtMs: DEADLINE_MS + 99 }),
      event({ id: 'e-4', stepName: 'wait_for_ipxe_chain', deadlineAtMs: DEADLINE_MS + 7 }),
    ];
    const step = { sagaName: 'enrich_via_pxe', stepName: 'wait_for_dhcp_offer', attempt: 0 };
    expect(stepDeadlineAtMs(events, step)).toBe(DEADLINE_MS);
    expect(stepDeadlineAtMs([event()], step)).toBeNull();
  });
});
