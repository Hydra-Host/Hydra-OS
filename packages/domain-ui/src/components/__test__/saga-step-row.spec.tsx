import {
  BOOT_CODES,
  foldSagaTimeline,
  type SagaJobState,
  type SagaPlanManifest,
  type TimelineEvent,
} from '@repo/utils';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BudgetTrack,
  formatStepClock,
  hasStepDetail,
  runAxis,
  SagaStepRow,
  StepBars,
  type SagaStepRowProps,
} from '../saga-step-row';

const at = (seconds: number) => new Date(Date.UTC(2026, 9, 3, 12, 0, seconds)).toISOString();

const event = (over: Partial<TimelineEvent> = {}): TimelineEvent => ({
  sagaName: 'enrich_via_pxe',
  stepName: 'power_off',
  operation: 'Power off server',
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

const ran = (start: number, end: number, { status = 'complete', ...over }: Partial<TimelineEvent> = {}) => [
  event({ ...over, status: 'running', occurredAt: at(start), recordedAt: at(start) }),
  event({ ...over, status, occurredAt: at(end), recordedAt: at(end) }),
];

function runOf(
  events: TimelineEvent[],
  jobState: SagaJobState = 'completed',
  manifest: SagaPlanManifest | null = null,
) {
  const run = foldSagaTimeline(events, { jobState, readManifest: () => manifest }).runs[0];
  if (run === undefined) throw new Error('no run');
  return run;
}

function renderRow(props: Partial<SagaStepRowProps> & Pick<SagaStepRowProps, 'step'>) {
  const handlers = { onToggle: vi.fn(), onSelect: vi.fn() };
  const view = render(
    <ul>
      <SagaStepRow
        axis={null}
        now={Date.now()}
        redact={false}
        focusShown={false}
        expanded={false}
        selected={false}
        {...handlers}
        {...props}
      />
    </ul>,
  );
  return { ...view, ...handlers };
}

const reason = { code: 'PXE-110', stage: 'chain', detail: 'The zone controller heard the NIC and refused it.' };

afterEach(() => vi.useRealTimers());

describe('formatStepClock', () => {
  it('uses the time of day when the step finished today and the date otherwise', () => {
    const endedAt = '2026-10-03T16:00:02.000Z';
    const ended = new Date(endedAt);
    expect(formatStepClock(endedAt, ended.getTime() + 60_000)).toBe(ended.toLocaleTimeString());
    expect(formatStepClock(endedAt, ended.getTime() + 36 * 60 * 60 * 1000)).toBe(ended.toLocaleString());
  });
});

describe('SagaStepRow', () => {
  it('names the step by its label beside the raw name and states its status in words', () => {
    const step = runOf(ran(0, 2)).steps[0];
    if (step === undefined) throw new Error('no step');
    renderRow({ step });
    expect(screen.getByText('Power off server')).toBeInTheDocument();
    expect(screen.getByText('power_off')).toBeInTheDocument();
    expect(screen.getByText(/^Done — /)).toHaveClass('sr-only');
    const finished = screen.getByText((_, node) => node?.nodeName === 'TIME');
    expect(finished.parentElement).toHaveTextContent(/^2\.0 s/);
    expect(finished).toHaveAttribute('dateTime', '2026-10-03T12:00:02.000Z');
  });

  it('badges the attempts and lists them for a step that needed a retry', () => {
    const step = runOf([
      ...ran(0, 1, { stepName: 'verify_power_off', operation: null, status: 'failed', error: 'still on' }),
      ...ran(2, 3, { stepName: 'verify_power_off', operation: null, attempt: 1 }),
    ]).steps[0];
    if (step === undefined) throw new Error('no step');
    renderRow({ step, expanded: true });
    expect(screen.getByText('2 attempts')).toBeInTheDocument();
    expect(screen.getByText('Attempt 1')).toBeInTheDocument();
    expect(screen.getByText('failed after 1.0 s')).toBeInTheDocument();
    expect(screen.getByText('· still on')).toBeInTheDocument();
    expect(screen.getByText('Attempt 2')).toBeInTheDocument();
    expect(screen.getByText(/^Retried — /)).toHaveClass('sr-only');
  });

  it('says a step the zone controller re-ran ran twice', () => {
    const step = runOf([...ran(0, 1), ...ran(4, 5)]).steps[0];
    if (step === undefined) throw new Error('no step');
    renderRow({ step });
    expect(screen.getByText('ran twice')).toBeInTheDocument();
    expect(screen.queryByText(/attempts$/)).not.toBeInTheDocument();
  });

  it('opens a failed boot wait on its reason, the catalog title and the operator remedy', () => {
    const step = runOf(
      ran(0, 19, { stepName: 'wait_for_dhcp_offer', status: 'failed', result: { outcome: 'refused', reason } }),
      'ended',
    ).steps[0];
    if (step === undefined) throw new Error('no step');
    renderRow({ step, expanded: true });
    expect(screen.getByText('PXE-110')).toBeInTheDocument();
    expect(screen.getByText(BOOT_CODES['PXE-110'].title)).toBeInTheDocument();
    expect(screen.getByText(BOOT_CODES['PXE-110'].remedy)).toBeInTheDocument();
    expect(screen.getByText(reason.detail)).toBeInTheDocument();
    expect(screen.getByText('Stage: chain · failed after 19.0 s of 5m 0s')).toBeInTheDocument();
    expect(screen.getByText('outcome')).toBeInTheDocument();
    expect(screen.getByText('refused')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Raw result' })).toHaveAttribute('aria-expanded', 'false');
  });

  it('defers the reason to the focus block when one is shown', () => {
    const step = runOf(ran(0, 19, { stepName: 'wait_for_dhcp_offer', status: 'failed', result: { reason } }), 'ended')
      .steps[0];
    if (step === undefined) throw new Error('no step');
    renderRow({ step, expanded: true, focusShown: true });
    expect(screen.getByText('The reason is shown above.')).toBeInTheDocument();
    expect(screen.queryByText(BOOT_CODES['PXE-110'].remedy)).not.toBeInTheDocument();
  });

  it('defers the error of a failed step without a reason to the focus block only when one is shown', () => {
    const step = runOf(ran(0, 2, { status: 'failed', error: 'BMC did not answer' }), 'ended').steps[0];
    if (step === undefined) throw new Error('no step');
    const { unmount } = renderRow({ step, expanded: true });
    expect(screen.getByText('BMC did not answer')).toBeInTheDocument();
    expect(screen.queryByText('The reason is shown above.')).not.toBeInTheDocument();
    unmount();
    renderRow({ step, expanded: true, focusShown: true });
    expect(screen.getByText('The reason is shown above.')).toBeInTheDocument();
    expect(screen.queryByText('BMC did not answer')).not.toBeInTheDocument();
  });

  it('keeps the error of a redacted failed step in the row while a focus block is shown', () => {
    const step = runOf(ran(0, 2, { status: 'failed', error: 'BMC did not answer' }), 'ended').steps[0];
    if (step === undefined) throw new Error('no step');
    renderRow({ step, expanded: true, focusShown: true, redact: true });
    expect(screen.getByText('BMC did not answer')).toBeInTheDocument();
    expect(screen.queryByText('The reason is shown above.')).not.toBeInTheDocument();
  });

  it('keeps the error but hides results and raw JSON in redact mode', () => {
    const step = runOf(
      ran(0, 2, { status: 'failed', error: 'BMC did not answer', result: { ip: '10.40.0.17' } }),
      'ended',
    ).steps[0];
    if (step === undefined) throw new Error('no step');
    renderRow({ step, expanded: true, redact: true });
    expect(screen.getByText('BMC did not answer')).toBeInTheDocument();
    expect(screen.queryByText('10.40.0.17')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Raw result' })).not.toBeInTheDocument();
  });

  it('hides the reason of a redacted failed step and folds no detail without an error or a retry', () => {
    const step = runOf(ran(0, 19, { stepName: 'wait_for_dhcp_offer', status: 'failed', result: { reason } }), 'ended')
      .steps[0];
    if (step === undefined) throw new Error('no step');
    expect(hasStepDetail(step, true)).toBe(false);
    const { container } = renderRow({ step, expanded: true, redact: true });
    expect(screen.queryByText('PXE-110')).not.toBeInTheDocument();
    expect(screen.queryByText(reason.detail)).not.toBeInTheDocument();
    expect(container.querySelector('.lucide-chevron-right')).toBeNull();
  });

  it('keeps the error of a redacted failed step but not its reason or its skew', () => {
    const step = runOf(
      [
        event({ stepName: 'wait_for_dhcp_offer', status: 'running', occurredAt: at(0), recordedAt: at(0) }),
        event({
          stepName: 'wait_for_dhcp_offer',
          status: 'failed',
          error: 'PXE-110 (chain): refused',
          result: { reason },
          occurredAt: at(19),
          recordedAt: at(29),
        }),
      ],
      'ended',
    ).steps[0];
    if (step === undefined) throw new Error('no step');
    const { container } = renderRow({ step, expanded: true, redact: true });
    expect(container.querySelector('.lucide-chevron-right')).not.toBeNull();
    expect(screen.getByText('PXE-110 (chain): refused')).toBeInTheDocument();
    expect(screen.queryByText('PXE-110')).not.toBeInTheDocument();
    expect(screen.queryByText('skew 10.0 s')).not.toBeInTheDocument();
  });

  it('keeps the attempts of a redacted retried step but not its reason', () => {
    const step = runOf(
      [
        ...ran(0, 1, { stepName: 'wait_for_dhcp_offer', status: 'failed', error: 'no offer' }),
        ...ran(2, 21, { stepName: 'wait_for_dhcp_offer', status: 'failed', attempt: 1, result: { reason } }),
      ],
      'ended',
    ).steps[0];
    if (step === undefined) throw new Error('no step');
    const { container } = renderRow({ step, expanded: true, redact: true });
    expect(container.querySelector('.lucide-chevron-right')).not.toBeNull();
    expect(screen.getByText('Attempt 2')).toBeInTheDocument();
    expect(screen.getByText('· no offer')).toBeInTheDocument();
    expect(screen.queryByText('PXE-110')).not.toBeInTheDocument();
  });

  it('agrees with its detail on a skew note that redact drops', () => {
    const step = runOf([
      event({ status: 'running', occurredAt: at(0), recordedAt: at(0) }),
      event({ status: 'complete', occurredAt: at(2), recordedAt: at(10) }),
    ]).steps[0];
    if (step === undefined) throw new Error('no step');
    expect(hasStepDetail(step, false)).toBe(true);
    const { unmount } = renderRow({ step, expanded: true });
    expect(screen.getByText('skew 8.0 s')).toBeInTheDocument();
    unmount();
    expect(hasStepDetail(step, true)).toBe(false);
    const { container } = renderRow({ step, expanded: true, redact: true });
    expect(screen.queryByText('skew 8.0 s')).not.toBeInTheDocument();
    expect(container.querySelector('.lucide-chevron-right')).toBeNull();
  });

  it('shows the budget, the time left and the deadline of a running wait step', () => {
    const startedMs = Date.parse(at(10));
    vi.useFakeTimers({ now: startedMs + 60_000 });
    const step = runOf(
      [
        event({
          stepName: 'wait_for_ipxe_chain',
          status: 'running',
          occurredAt: at(10),
          deadlineAtMs: startedMs + 240_000,
        }),
      ],
      'open',
    ).steps[0];
    if (step === undefined) throw new Error('no step');
    renderRow({ step, now: startedMs + 60_000 });
    expect(screen.getByText('1m 0s of 4m 0s')).toBeInTheDocument();
    expect(screen.getByText(/^3m 0s left · deadline/)).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: 'Time used of the step budget' })).toBeInTheDocument();
    expect(screen.getByText('running for 1m 0s')).toBeInTheDocument();
    expect(screen.getAllByText(/\bleft\b/)).toHaveLength(1);
  });

  it('shows the budget of a step still to come and says not run once the job ended', () => {
    const manifest = {
      steps: [{ step_name: 'wait_for_dhcp_offer', operation: 'Wait for a DHCP request', group: 'network_boot' }],
    };
    const planRow = event({ stepName: '__plan__', operation: null, status: 'running' });
    const upcoming = runOf([planRow], 'open', manifest).steps[0];
    const skipped = runOf([planRow, event({ stepName: 'power_off' })], 'ended', manifest).steps[1];
    if (upcoming === undefined || skipped === undefined) throw new Error('no step');
    const { unmount } = renderRow({ step: upcoming });
    expect(screen.getByText('5m 0s budget')).toBeInTheDocument();
    unmount();
    renderRow({ step: skipped });
    expect(screen.getByText('not run')).toBeInTheDocument();
  });

  it('says a deliberately skipped step was skipped and opens on its reason, never by itself', () => {
    // the fold never emits skipped; a producer with a skip semantic sets it on the step
    const ended = runOf(ran(0, 1, { result: { reason: 'no source is configured' } }), 'completed').steps[0];
    if (ended === undefined) throw new Error('no step');
    const step = { ...ended, status: 'skipped' as const };
    expect(hasStepDetail(step, false)).toBe(true);
    const { unmount } = renderRow({ step });
    expect(screen.getByText(/^Skipped — /)).toHaveClass('sr-only');
    expect(screen.getByText('skipped')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Skipped — / })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('no source is configured')).not.toBeInTheDocument();
    unmount();
    renderRow({ step, expanded: true });
    expect(screen.getByText('reason')).toBeInTheDocument();
    expect(screen.getByText('no source is configured')).toBeInTheDocument();
  });

  it('links a started step without detail when it is clicked', () => {
    const step = runOf(ran(0, 1)).steps[0];
    if (step === undefined) throw new Error('no step');
    const { onSelect, onToggle } = renderRow({ step });
    fireEvent.click(screen.getByRole('button', { name: /Power off server/ }));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onToggle).not.toHaveBeenCalled();
  });

  it('toggles the detail and links the step when the row has detail', () => {
    const step = runOf(ran(0, 1, { status: 'failed', error: 'boom' }), 'ended').steps[0];
    if (step === undefined) throw new Error('no step');
    const { onSelect, onToggle } = renderRow({ step });
    fireEvent.click(screen.getByRole('button', { name: /Power off server/ }));
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('keeps the raw result inert until it is opened', () => {
    const step = runOf(ran(0, 2, { result: { ip: '10.40.0.17' } })).steps[0];
    if (step === undefined) throw new Error('no step');
    renderRow({ step, expanded: true });
    const raw = screen.getByText(/"ip": "10.40.0.17"/);
    expect(raw.closest('[inert]')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Raw result' }));
    expect(raw.closest('[inert]')).toBeNull();
  });

  it('draws a bar per execution and a dashed track for a running budget', () => {
    const startedMs = Date.parse(at(10));
    const run = runOf(
      [
        ...ran(0, 4),
        event({
          stepName: 'wait_for_ipxe_chain',
          status: 'running',
          occurredAt: at(10),
          deadlineAtMs: startedMs + 240_000,
        }),
      ],
      'open',
    );
    const axis = runAxis(run, startedMs + 30_000);
    const step = run.steps[1];
    if (step === undefined || axis === null) throw new Error('no step');
    const { container } = renderRow({ step, axis, now: startedMs + 30_000 });
    expect([...container.querySelectorAll('[data-bar]')].map((node) => node.getAttribute('data-bar'))).toEqual([
      'budget',
      'running',
    ]);
    expect(axis.spanMs).toBe(60_000);
  });

  it('fits a running run to the time that ran and holds the axis still between ticks', () => {
    const startedMs = Date.parse(at(301));
    const run = runOf(
      [
        ...ran(0, 300),
        event({ stepName: 'phone_home', status: 'running', occurredAt: at(301), deadlineAtMs: startedMs + 1_800_000 }),
      ],
      'open',
    );
    const now = Date.parse(at(375));
    expect(runAxis(run, now)?.spanMs).toBe(480_000);
    expect(runAxis(run, now + 1_000)?.spanMs).toBe(480_000);
    expect(runAxis(run, Date.parse(at(401)))?.spanMs).toBe(600_000);
  });

  it('gives an ended run its exact span', () => {
    const run = runOf([...ran(0, 4), ...ran(5, 47)], 'completed');
    expect(runAxis(run, Date.parse(at(900)))?.spanMs).toBe(47_000);
  });

  it('counts a running step in whole seconds', () => {
    const step = runOf([event({ status: 'running', occurredAt: at(10) })], 'open').steps[0];
    if (step === undefined) throw new Error('no step');
    renderRow({ step, now: Date.parse(at(22)) + 300 });
    expect(screen.getByText('running for 12s')).toBeInTheDocument();
  });
});

describe('StepBars', () => {
  it('redraws the running bar when the axis rescales and keeps it between ticks', () => {
    const run = runOf([event({ status: 'running', occurredAt: at(0) })], 'open');
    const step = run.steps[0];
    if (step === undefined) throw new Error('no step');
    const startMs = Date.parse(at(0));
    const draw = (now: number) => (
      <StepBars step={step} axis={{ startMs, spanMs: 60_000 * (now > startMs + 49_000 ? 1.5 : 1) }} now={now} />
    );
    const { container, rerender } = render(draw(startMs + 40_000));
    const first = container.querySelector('[data-bar="running"]');
    rerender(draw(startMs + 41_000));
    expect(container.querySelector('[data-bar="running"]')).toBe(first);
    rerender(draw(startMs + 50_000));
    expect(container.querySelector('[data-bar="running"]')).not.toBe(first);
  });
});

describe('BudgetTrack', () => {
  it('draws a dashed track over the budget of a running execution and nothing for a finished one', () => {
    const startedMs = Date.parse(at(10));
    const run = runOf(
      [
        ...ran(0, 4),
        event({
          stepName: 'wait_for_ipxe_chain',
          status: 'running',
          occurredAt: at(10),
          deadlineAtMs: startedMs + 240_000,
        }),
      ],
      'open',
    );
    const axis = runAxis(run, startedMs + 30_000);
    const finished = run.steps[0]?.latest ?? null;
    const running = run.steps[1]?.latest ?? null;
    if (axis === null || finished === null || running === null) throw new Error('no execution');
    const { container, unmount } = render(<BudgetTrack execution={running} axis={axis} />);
    const track = container.querySelector('[data-bar="budget"]');
    expect(track).toHaveClass(
      'border-status-info/50',
      'absolute',
      'inset-y-0',
      'rounded-sm',
      'border',
      'border-dashed',
    );
    expect(track).toHaveStyle({ left: '16.667%', width: '83.333%' });
    expect(track).toHaveAttribute('data-clipped');
    expect(track).toHaveClass('border-r-0');
    unmount();
    expect(render(<BudgetTrack execution={finished} axis={axis} />).container).toBeEmptyDOMElement();
  });

  it('draws nothing for a budget that starts past the axis end', () => {
    const run = runOf(
      [
        ...ran(0, 4),
        event({
          stepName: 'wait_for_ipxe_chain',
          status: 'running',
          occurredAt: at(70),
          deadlineAtMs: Date.parse(at(70)) + 60_000,
        }),
      ],
      'open',
    );
    const running = run.steps[1]?.latest ?? null;
    if (running === null) throw new Error('no execution');
    const { container } = render(
      <BudgetTrack execution={running} axis={{ startMs: Date.parse(at(0)), spanMs: 60_000 }} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('draws a budget that fits the axis in full', () => {
    const startedMs = Date.parse(at(10));
    const run = runOf(
      [
        ...ran(0, 4),
        event({
          stepName: 'wait_for_ipxe_chain',
          status: 'running',
          occurredAt: at(10),
          deadlineAtMs: startedMs + 20_000,
        }),
      ],
      'open',
    );
    const axis = runAxis(run, startedMs + 30_000);
    const running = run.steps[1]?.latest ?? null;
    if (axis === null || running === null) throw new Error('no execution');
    const { container } = render(<BudgetTrack execution={running} axis={axis} />);
    const track = container.querySelector('[data-bar="budget"]');
    expect(track).toHaveStyle({ left: '16.667%', width: '33.333%' });
    expect(track).not.toHaveAttribute('data-clipped');
  });
});
