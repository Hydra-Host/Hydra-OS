import {
  BOOT_CODES,
  foldSagaTimeline,
  type SagaJobState,
  type SagaPlanManifest,
  type TimelineEvent,
} from '@repo/utils';
import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RENTER_RETRY_NOTE, SagaStepFocus, STOPPED_FOCUS_NOTE } from '../saga-step-focus';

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

const manifest: SagaPlanManifest = {
  steps: [
    { step_name: 'power_off', operation: 'Power off server', group: 'power_cycle' },
    { step_name: 'wait_for_ipxe_chain', operation: 'Wait for the boot script fetch', group: 'network_boot' },
  ],
};

function runOf(events: TimelineEvent[], jobState: SagaJobState) {
  const planRow = event({ stepName: '__plan__', status: 'running' });
  const run = foldSagaTimeline([planRow, ...events], { jobState, readManifest: () => manifest }).runs[0];
  if (run === undefined) throw new Error('no run');
  return run;
}

const reason = { code: 'PXE-110', stage: 'chain', detail: 'refused' };

afterEach(() => vi.useRealTimers());

describe('SagaStepFocus', () => {
  it('counts down the running wait step against its budget', () => {
    const startedMs = Date.parse(at(10));
    vi.useFakeTimers({ now: startedMs + 72_000 });
    render(
      <SagaStepFocus
        run={runOf(
          [
            ...ran('power_off', 1, 2),
            event({
              stepName: 'wait_for_ipxe_chain',
              status: 'running',
              occurredAt: at(10),
              deadlineAtMs: startedMs + 240_000,
            }),
          ],
          'open',
        )}
      />,
    );
    expect(screen.getByText('Running')).toBeInTheDocument();
    expect(screen.getByText('Step 2 of 2 · Network boot')).toBeInTheDocument();
    expect(screen.getByText('Wait for the boot script fetch')).toBeInTheDocument();
    expect(screen.getByText('2m 48s')).toBeInTheDocument();
    expect(screen.getByText(/^left of 4m 0s · deadline/)).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: 'Time used of the step budget' })).toBeInTheDocument();
  });

  it('states the failed step with its reason and the operator remedy, and no action', () => {
    render(
      <SagaStepFocus
        run={runOf(ran('wait_for_ipxe_chain', 0, 19, { status: 'failed', result: { reason } }), 'ended')}
      />,
    );
    expect(screen.getByText('Failed')).toBeInTheDocument();
    expect(screen.getByText('Step 2 of 2 · Network boot · after 19.0 s')).toBeInTheDocument();
    expect(screen.getByText('PXE-110')).toBeInTheDocument();
    expect(screen.getByText(BOOT_CODES['PXE-110'].title)).toBeInTheDocument();
    expect(screen.getByText(BOOT_CODES['PXE-110'].remedy)).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('tells a renter how to try again and shows no reason', () => {
    render(
      <SagaStepFocus
        redact
        run={runOf(ran('wait_for_ipxe_chain', 0, 19, { status: 'failed', result: { reason } }), 'ended')}
      />,
    );
    expect(screen.getByText(RENTER_RETRY_NOTE)).toBeInTheDocument();
    expect(screen.queryByText('PXE-110')).not.toBeInTheDocument();
  });

  it('states the stopped step for a cancelled job', () => {
    render(
      <SagaStepFocus
        run={runOf([event({ stepName: 'wait_for_ipxe_chain', status: 'running', occurredAt: at(5) })], 'ended')}
      />,
    );
    expect(screen.getByText('Stopped')).toBeInTheDocument();
    expect(screen.getByText(STOPPED_FOCUS_NOTE)).toBeInTheDocument();
  });

  it('says the job ended between steps when it stopped after a finished step', () => {
    render(<SagaStepFocus run={runOf(ran('power_off', 1, 2), 'ended')} />);
    expect(screen.getByText('Stopped')).toBeInTheDocument();
    expect(screen.getByText('1 of 2 steps')).toBeInTheDocument();
    expect(screen.getByText('The job ended between steps')).toBeInTheDocument();
    expect(screen.queryByText('The job ended before any step ran')).not.toBeInTheDocument();
  });

  it('says the job ended before any step ran when no step started', () => {
    render(<SagaStepFocus run={runOf([], 'ended')} />);
    expect(screen.getByText('Stopped')).toBeInTheDocument();
    expect(screen.getByText('0 of 2 steps')).toBeInTheDocument();
    expect(screen.getByText('The job ended before any step ran')).toBeInTheDocument();
  });

  it('says when every step finished and names a step that ran more than once', () => {
    render(
      <SagaStepFocus
        run={runOf(
          [...ran('power_off', 0, 1), ...ran('power_off', 3, 4), ...ran('wait_for_ipxe_chain', 5, 9)],
          'completed',
        )}
      />,
    );
    expect(screen.getByText('Done')).toBeInTheDocument();
    expect(screen.getByText('All steps finished')).toBeInTheDocument();
    expect(screen.getByText('Power off server ran 2 times.')).toBeInTheDocument();
  });

  it('says the node has not come back when the install is waiting for phone-home', () => {
    render(
      <SagaStepFocus
        pendingPhoneHome
        run={runOf([...ran('power_off', 0, 1), ...ran('wait_for_ipxe_chain', 5, 9)], 'completed')}
      />,
    );
    expect(screen.getByText('Steps finished. Waiting for the node to come back online.')).toBeInTheDocument();
    expect(screen.queryByText('All steps finished')).not.toBeInTheDocument();
  });

  it('states a saga failure that no step reported', () => {
    render(
      <SagaStepFocus
        run={runOf(
          [
            ...ran('power_off', 0, 1),
            event({ stepName: '__plan__', status: 'failed', error: 'lock wait exceeded', occurredAt: at(2) }),
          ],
          'ended',
        )}
      />,
    );
    expect(screen.getByText('The saga failed before a step reported it')).toBeInTheDocument();
    expect(screen.getByText('lock wait exceeded')).toBeInTheDocument();
  });

  it('hides a saga failure that no step reported from a renter and says how to try again', () => {
    render(
      <SagaStepFocus
        redact
        run={runOf(
          [
            ...ran('power_off', 0, 1),
            event({ stepName: '__plan__', status: 'failed', error: 'lock wait exceeded', occurredAt: at(2) }),
          ],
          'ended',
        )}
      />,
    );
    expect(screen.getByText('The saga failed before a step reported it')).toBeInTheDocument();
    expect(screen.getByText(RENTER_RETRY_NOTE)).toBeInTheDocument();
    expect(screen.queryByText('lock wait exceeded')).not.toBeInTheDocument();
  });
});
