import { Badge } from '@repo/ui/components/badge';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@repo/ui/components/collapsible';
import { Progress } from '@repo/ui/components/progress';
import { cn } from '@repo/ui/utils';
import {
  bootCodeSpec,
  formatDuration,
  isRecord,
  type ExecutionStatus,
  type StepExecution,
  type TimelineGroup,
  type TimelineRun,
  type TimelineStep,
} from '@repo/utils';
import { Braces, ChevronRight } from 'lucide-react';
import { Fragment, useId, useState } from 'react';
import { waitStepReason, type WaitStepReason } from '../hooks/onboarding-attempt';
import { formatLiveMs } from './step-clock';
import { StepIcon } from './step-icon';

export const SKEW_NOTE_MS = 5_000;

export function formatStepMs(ms: number): string {
  if (ms < 1000) return '< 1 s';
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return formatDuration(Math.floor(ms / 1000));
}

export function stepLabel(step: Pick<TimelineStep, 'operation' | 'stepName'>): string {
  return step.operation ?? step.stepName;
}

export function clockTime(ms: number): string {
  return new Date(ms).toLocaleTimeString();
}

export function formatStepClock(endedAt: string, now: number): string {
  const ended = new Date(endedAt);
  const current = new Date(now);
  const sameDay =
    ended.getFullYear() === current.getFullYear() &&
    ended.getMonth() === current.getMonth() &&
    ended.getDate() === current.getDate();
  return sameDay ? ended.toLocaleTimeString() : ended.toLocaleString();
}

export interface RunAxis {
  startMs: number;
  spanMs: number;
}

const LIVE_AXIS_SPANS_S = [60, 90, 120, 180, 240, 300, 360, 480, 600, 720, 900, 1200, 1500, 1800, 2400, 3000, 3600];
const LIVE_AXIS_HEADROOM = 1.2;

// a running run's axis fits what ran plus headroom and grows only in these steps, so bars hold still between ticks
export function runAxis(run: TimelineRun, now: number): RunAxis | null {
  if (run.startedAt === null) return null;
  const startMs = Date.parse(run.startedAt);
  if (run.status !== 'running') {
    const endMs = run.endedAt === null ? now : Date.parse(run.endedAt);
    return { startMs, spanMs: Math.max(1, endMs - startMs) };
  }
  const neededS = (Math.max(0, now - startMs) * LIVE_AXIS_HEADROOM) / 1000;
  const spanS = LIVE_AXIS_SPANS_S.find((candidate) => candidate >= neededS) ?? Math.ceil(neededS / 1800) * 1800;
  return { startMs, spanMs: spanS * 1000 };
}

// a running run or group keeps counting across the gap between two steps, where its last step already ended
export function elapsedText(span: TimelineGroup | TimelineRun, now: number): string | null {
  if (span.startedAt === null) return null;
  const startMs = Date.parse(span.startedAt);
  if (span.status === 'running' || span.endedAt === null) return formatLiveMs(now - startMs);
  return formatStepMs(Math.max(0, Date.parse(span.endedAt) - startMs));
}

export function axisPercent(offsetMs: number, axis: RunAxis): string {
  return `${Math.min(100, Math.max(0, (offsetMs / axis.spanMs) * 100)).toFixed(3)}%`;
}

// an open execution runs to now while it can still finish, and to the axis end once it stopped
export function executionEndMs(execution: StepExecution, axis: RunAxis, now: number): number {
  if (execution.endedAt !== null) return Date.parse(execution.endedAt);
  return execution.status === 'running' || execution.status === 'waiting' ? now : axis.startMs + axis.spanMs;
}

// the running bar and the now line are activity indicators, so they glide with the clock whatever the motion preference
export const LIVE_GLIDE = 'transition-[left,width] duration-1000 ease-linear';

export const BAR_CLASS: Record<ExecutionStatus, string> = {
  complete: 'bg-status-online',
  running: 'bg-status-info',
  failed: 'bg-status-offline',
  retried: 'bg-status-warning',
  stopped: 'bg-text-muted',
  waiting: 'bg-status-info/50',
};

// a budget that runs past the axis end stops at the edge with its right side open
export function BudgetTrack({ execution, axis }: { execution: StepExecution; axis: RunAxis }) {
  if (execution.status !== 'running' || execution.budgetMs === null) return null;
  const offsetMs = Date.parse(execution.startedAt) - axis.startMs;
  if (offsetMs >= axis.spanMs) return null;
  const clipped = offsetMs + execution.budgetMs > axis.spanMs;
  return (
    <span
      data-bar="budget"
      data-clipped={clipped ? '' : undefined}
      className={cn(
        'border-status-info/50 absolute inset-y-0 rounded-sm border border-dashed',
        clipped && 'rounded-r-none border-r-0',
      )}
      style={{
        left: axisPercent(offsetMs, axis),
        width: axisPercent(Math.min(execution.budgetMs, axis.spanMs - offsetMs), axis),
      }}
    />
  );
}

export function StepBars({ step, axis, now }: { step: TimelineStep; axis: RunAxis; now: number }) {
  return (
    <span className="relative block h-2 w-full" aria-hidden>
      {step.executions.map((execution, index) => {
        const startMs = Date.parse(execution.startedAt);
        // a running bar remounts when the axis rescales, so it snaps with the finished bars instead of gliding
        const key = execution.status === 'running' ? `${index}:${axis.spanMs}` : String(index);
        return (
          <Fragment key={key}>
            <BudgetTrack execution={execution} axis={axis} />
            <span
              data-bar={execution.status}
              className={cn(
                'absolute inset-y-0 min-w-0.5 rounded-sm',
                BAR_CLASS[execution.status],
                execution.status === 'running' && LIVE_GLIDE,
              )}
              style={{
                left: axisPercent(startMs - axis.startMs, axis),
                width: axisPercent(executionEndMs(execution, axis, now) - startMs, axis),
              }}
            />
          </Fragment>
        );
      })}
    </span>
  );
}

export function BudgetBlock({ execution, now }: { execution: StepExecution; now: number }) {
  if (execution.budgetMs === null) return null;
  const startedMs = Date.parse(execution.startedAt);
  const usedMs = Math.max(0, now - startedMs);
  const deadlineMs = execution.deadlineAtMs ?? startedMs + execution.budgetMs;
  return (
    <div className="space-y-1 pb-2 pl-7 text-xs">
      <div className="flex flex-wrap justify-between gap-2 tabular-nums">
        <span>
          {formatLiveMs(usedMs)} of {formatStepMs(execution.budgetMs)}
        </span>
        <span className="text-text-muted">
          {formatLiveMs(deadlineMs - now)} left · deadline{' '}
          <time dateTime={new Date(deadlineMs).toISOString()}>{clockTime(deadlineMs)}</time>
        </span>
      </div>
      <Progress
        value={Math.min(100, (usedMs / execution.budgetMs) * 100)}
        aria-label="Time used of the step budget"
        className="[&>div]:h-1"
      />
    </div>
  );
}

export function ReasonHeading({ reason }: { reason: WaitStepReason }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Badge variant="destructive" size="sm">
        {reason.code}
      </Badge>
      <span className="font-medium">{bootCodeSpec(reason.code).title}</span>
    </div>
  );
}

function failedAfter(execution: StepExecution): string | null {
  if (execution.durationMs === null) return null;
  const used = formatStepMs(execution.durationMs);
  return execution.budgetMs === null
    ? `failed after ${used}`
    : `failed after ${used} of ${formatStepMs(execution.budgetMs)}`;
}

function ReasonBlock({ reason, execution }: { reason: WaitStepReason; execution: StepExecution }) {
  const facts = [reason.stage === null ? null : `Stage: ${reason.stage}`, failedAfter(execution)].filter(
    (fact): fact is string => fact !== null,
  );
  return (
    <div className="space-y-1">
      <ReasonHeading reason={reason} />
      <p>{reason.detail}</p>
      <p className="text-text-muted">{bootCodeSpec(reason.code).remedy}</p>
      {facts.length > 0 && <p className="text-text-muted text-xs tabular-nums">{facts.join(' · ')}</p>}
    </div>
  );
}

function hasValue(value: unknown): boolean {
  return value !== null && value !== undefined;
}

function skewNote(execution: StepExecution): string | null {
  if (execution.skewMs === null || Math.abs(execution.skewMs) <= SKEW_NOTE_MS) return null;
  return `skew ${(execution.skewMs / 1000).toFixed(1)} s`;
}

interface StepDetailParts {
  latest: StepExecution;
  attempts: boolean;
  reason: WaitStepReason | null;
  error: string | null;
  skew: string | null;
  result: { value: unknown; skip: string | null } | null;
}

// a renter sees the attempts and the error, never the result, the reason read from it or the clock skew
function detailParts(step: TimelineStep, redact: boolean): StepDetailParts | null {
  const latest = step.latest;
  if (latest === null) return null;
  const reason = redact || step.status !== 'failed' ? null : waitStepReason(latest.result);
  const parts: StepDetailParts = {
    latest,
    attempts: step.executions.length > 1,
    reason,
    error: reason === null ? latest.error : null,
    skew: redact ? null : skewNote(latest),
    result:
      redact || !hasValue(latest.result) ? null : { value: latest.result, skip: reason === null ? null : 'reason' },
  };
  const { attempts, error, skew, result } = parts;
  return attempts || reason !== null || error !== null || skew !== null || result !== null ? parts : null;
}

export function hasStepDetail(step: TimelineStep, redact: boolean): boolean {
  return detailParts(step, redact) !== null;
}

function executionTiming(execution: StepExecution): string {
  switch (execution.status) {
    case 'running':
    case 'waiting':
      return 'running';
    case 'failed':
    case 'retried':
      return execution.durationMs === null ? '' : `failed after ${formatStepMs(execution.durationMs)}`;
    case 'complete':
    case 'stopped':
      return execution.durationMs === null ? '' : formatStepMs(execution.durationMs);
    default: {
      const _exhaustive: never = execution.status;
      return _exhaustive;
    }
  }
}

function ExecutionList({ step }: { step: TimelineStep }) {
  return (
    <ul className="space-y-1">
      {step.executions.map((execution, index) => {
        const rerun = step.executions.slice(0, index).some((earlier) => earlier.attempt === execution.attempt);
        return (
          <li key={index} className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <StepIcon status={execution.status} size={14} />
            <span>{rerun ? `Attempt ${execution.attempt + 1} · re-run` : `Attempt ${execution.attempt + 1}`}</span>
            <span className="text-text-muted tabular-nums">{executionTiming(execution)}</span>
            {execution.error !== null && <span className="text-text-muted">· {execution.error}</span>}
          </li>
        );
      })}
    </ul>
  );
}

function displayValue(value: unknown): string {
  if (value === null || typeof value !== 'object') return String(value);
  if (Array.isArray(value) && value.every((item) => item === null || typeof item !== 'object')) {
    return value.map(String).join(', ');
  }
  return JSON.stringify(value);
}

function ResultRows({ result, skip }: { result: unknown; skip: string | null }) {
  const [rawOpen, setRawOpen] = useState(false);
  const rows = isRecord(result) ? Object.entries(result).filter(([key]) => key !== skip) : [];
  return (
    <div className="space-y-1">
      {rows.length > 0 && (
        <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-xs">
          {rows.map(([key, value]) => (
            <div key={key} className="contents">
              <dt className="text-text-muted font-mono">{key}</dt>
              <dd className="font-mono break-words">{displayValue(value)}</dd>
            </div>
          ))}
        </dl>
      )}
      <Collapsible open={rawOpen} onOpenChange={setRawOpen}>
        <CollapsibleTrigger className="text-text-muted hover:text-foreground inline-flex items-center gap-1 text-xs">
          <Braces className="h-3.5 w-3.5" aria-hidden />
          Raw result
        </CollapsibleTrigger>
        {/* the shared panel stays mounted and displayed while closed; inert keeps it out of reach */}
        <CollapsibleContent inert={!rawOpen}>
          <div>
            <pre className="bg-bg-secondary mt-1 max-h-48 overflow-auto rounded-sm p-2 font-mono text-xs whitespace-pre-wrap">
              {JSON.stringify(result, null, 2)}
            </pre>
          </div>
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}

function StepDetail({
  id,
  step,
  parts,
  redact,
  focusShown,
}: {
  id: string;
  step: TimelineStep;
  parts: StepDetailParts;
  redact: boolean;
  focusShown: boolean;
}) {
  // the operator's Failed frame states this step's reason or error; the renter's frame states neither
  const deferred = focusShown && !redact && step.status === 'failed' && (parts.reason !== null || parts.error !== null);
  return (
    <div id={id} className="space-y-2 pb-3 pl-7 text-sm">
      {parts.attempts && <ExecutionList step={step} />}
      {deferred ? (
        <p className="text-text-muted text-xs">The reason is shown above.</p>
      ) : parts.reason !== null ? (
        <ReasonBlock reason={parts.reason} execution={parts.latest} />
      ) : parts.error !== null ? (
        <p className="text-status-offline whitespace-pre-wrap">{parts.error}</p>
      ) : null}
      {parts.skew !== null && <p className="text-text-muted text-xs">{parts.skew}</p>}
      {parts.result !== null && <ResultRows result={parts.result.value} skip={parts.result.skip} />}
    </div>
  );
}

function StepChips({ step }: { step: TimelineStep }) {
  const reruns = step.executions.length - step.attemptCount;
  return (
    <>
      {step.attemptCount > 1 && (
        <Badge variant="warning" size="sm">
          {step.attemptCount} attempts
        </Badge>
      )}
      {reruns > 0 && (
        <span className="text-text-dim text-xs">
          {step.executions.length === 2 ? 'ran twice' : `ran ${step.executions.length} times`}
        </span>
      )}
      {step.origin === 'hub' && (
        <Badge variant="outline" size="sm">
          hub
        </Badge>
      )}
    </>
  );
}

function StepTime({ step, now }: { step: TimelineStep; now: number }) {
  const latest = step.latest;
  if (step.status === 'skipped') return <span className="text-text-dim">skipped</span>;
  if (latest === null) {
    if (step.status === 'not_run') return <span className="text-text-dim">not run</span>;
    return step.budgetMs === null ? null : <span className="text-text-dim">{formatStepMs(step.budgetMs)} budget</span>;
  }
  if (step.status === 'running')
    return <span className="block">running for {formatLiveMs(now - Date.parse(latest.startedAt))}</span>;
  if (step.status === 'waiting') return <span className="text-text-dim">waiting</span>;
  const duration = latest.durationMs === null ? null : formatStepMs(latest.durationMs);
  const endedAt = latest.endedAt;
  if (duration === null && endedAt === null) return null;
  return (
    <>
      {duration}
      {duration !== null && endedAt !== null ? ' · ' : null}
      {endedAt !== null && <time dateTime={endedAt}>{formatStepClock(endedAt, now)}</time>}
    </>
  );
}

const ROW_GRID =
  'grid w-full grid-cols-[16px_minmax(0,1fr)_max-content_16px] items-start gap-3 rounded-sm px-1 py-2 text-left text-sm @min-[34rem]:grid-cols-[16px_minmax(0,16rem)_minmax(0,1fr)_max-content_16px]';

export interface SagaStepRowProps {
  step: TimelineStep;
  axis: RunAxis | null;
  now: number;
  redact: boolean;
  focusShown: boolean;
  expanded: boolean;
  onToggle: () => void;
  selected: boolean;
  onSelect?: () => void;
}

export function SagaStepRow({
  step,
  axis,
  now,
  redact,
  focusShown,
  expanded,
  onToggle,
  selected,
  onSelect,
}: SagaStepRowProps) {
  const detailId = useId();
  const parts = detailParts(step, redact);
  const detailed = parts !== null;
  const latest = step.latest;
  const interactive = detailed || (onSelect !== undefined && latest !== null);
  const summary = (
    <>
      <StepIcon status={step.status} className="mt-0.5" focusable={!interactive} />
      <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
        <span className="truncate">{stepLabel(step)}</span>
        {step.operation !== null && <span className="text-text-muted font-mono text-xs">{step.stepName}</span>}
        <StepChips step={step} />
      </span>
      <span className="hidden self-center @min-[34rem]:block">
        {axis !== null && <StepBars step={step} axis={axis} now={now} />}
      </span>
      <span className="text-text-muted text-right font-mono text-xs tabular-nums">
        <StepTime step={step} now={now} />
      </span>
      {detailed ? (
        <ChevronRight
          aria-hidden
          className={cn('text-text-muted mt-0.5 h-4 w-4 transition-transform', expanded && 'rotate-90')}
        />
      ) : (
        <span />
      )}
    </>
  );
  const rowClass = cn(ROW_GRID, selected && 'bg-hover-bg');
  return (
    <li data-step-key={step.key} aria-current={selected ? 'step' : undefined}>
      {detailed ? (
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={detailId}
          onClick={() => {
            onToggle();
            onSelect?.();
          }}
          className={cn(rowClass, 'hover:bg-hover-bg/70')}
        >
          {summary}
        </button>
      ) : interactive ? (
        <button type="button" onClick={onSelect} className={cn(rowClass, 'hover:bg-hover-bg/70')}>
          {summary}
        </button>
      ) : (
        <div className={rowClass}>{summary}</div>
      )}
      {step.status === 'running' && !focusShown && latest !== null && <BudgetBlock execution={latest} now={now} />}
      {parts !== null && expanded && (
        <StepDetail id={detailId} step={step} parts={parts} redact={redact} focusShown={focusShown} />
      )}
    </li>
  );
}
