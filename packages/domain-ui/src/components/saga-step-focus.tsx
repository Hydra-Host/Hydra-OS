import { Badge } from '@repo/ui/components/badge';
import { Progress } from '@repo/ui/components/progress';
import { cn } from '@repo/ui/utils';
import { bootCodeSpec, stepGroupLabel, type RunStatus, type TimelineRun, type TimelineStep } from '@repo/utils';
import { TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';
import { waitStepReason } from '../hooks/onboarding-attempt';
import { clockTime, formatStepMs, ReasonHeading, stepLabel } from './saga-step-row';
import { RUN_BADGE } from './saga-step-timeline';
import { formatLiveMs, useNow } from './step-clock';

export const STOPPED_FOCUS_NOTE = 'The job ended before this step finished. The steps after it did not run.';
export const RENTER_RETRY_NOTE = 'Use Reprovision at the top of this page to try again.';
export const NODE_NOT_BACK_NOTE = 'Waiting for the node to come back online.';
export const WAITING_FOR_NODE_NOTE = `Steps finished. ${NODE_NOT_BACK_NOTE}`;

const TONE_BORDER: Record<RunStatus, string> = {
  running: 'border-l-status-info',
  failed: 'border-l-status-offline',
  stopped: 'border-l-text-muted',
  complete: 'border-l-status-online',
};

function Frame({ tone, meta, children }: { tone: RunStatus; meta: string; children: ReactNode }) {
  const badge = RUN_BADGE[tone];
  return (
    <section
      aria-label="Current step"
      className={cn('border-border-dim space-y-2 rounded-md border border-l-2 p-3', TONE_BORDER[tone])}
    >
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Badge variant={badge.variant} size="sm">
          {badge.label}
        </Badge>
        <span className="text-text-muted tabular-nums">{meta}</span>
      </div>
      {children}
    </section>
  );
}

function Title({ step }: { step: TimelineStep }) {
  return (
    <div className="flex flex-wrap items-baseline gap-2">
      <span className="text-base font-medium">{stepLabel(step)}</span>
      {step.operation !== null && <span className="text-text-muted font-mono text-xs">{step.stepName}</span>}
    </div>
  );
}

function position(run: TimelineRun, step: TimelineStep): string {
  const parts = [`Step ${run.steps.indexOf(step) + 1} of ${run.steps.length}`];
  if (run.planned && step.groupId !== null) parts.push(stepGroupLabel(step.groupId));
  return parts.join(' · ');
}

// the same clock as the rail's BudgetBlock, laid out to lead with the time left
function RunningBody({ step, now }: { step: TimelineStep; now: number }) {
  const latest = step.latest;
  if (latest === null) return null;
  const startedMs = Date.parse(latest.startedAt);
  const usedMs = Math.max(0, now - startedMs);
  if (latest.budgetMs === null) {
    return (
      <p className="tabular-nums">
        <span className="text-lg font-semibold">{formatLiveMs(usedMs)}</span>{' '}
        <span className="text-text-muted">so far · started {clockTime(startedMs)}</span>
      </p>
    );
  }
  const deadlineMs = latest.deadlineAtMs ?? startedMs + latest.budgetMs;
  return (
    <>
      <p className="tabular-nums">
        <span className="text-lg font-semibold">{formatLiveMs(deadlineMs - now)}</span>{' '}
        <span className="text-text-muted">
          left of {formatStepMs(latest.budgetMs)} · deadline{' '}
          <time dateTime={new Date(deadlineMs).toISOString()}>{clockTime(deadlineMs)}</time>
        </span>
      </p>
      <Progress
        value={Math.min(100, (usedMs / latest.budgetMs) * 100)}
        aria-label="Time used of the step budget"
        className="[&>div]:h-1"
      />
    </>
  );
}

export interface SagaStepFocusProps {
  run: TimelineRun;
  /** Renter view: no reasons or errors, and the way to try again. */
  redact?: boolean;
  /** The install's steps are done and the new OS has not phoned home. */
  pendingPhoneHome?: boolean;
}

export function SagaStepFocus({ run, redact = false, pendingPhoneHome = false }: SagaStepFocusProps) {
  const now = useNow(run.running !== null);
  if (run.steps.length === 0) return null;
  const elapsed =
    run.startedAt === null ? null : (run.endedAt === null ? now : Date.parse(run.endedAt)) - Date.parse(run.startedAt);

  if (run.running !== null) {
    return (
      <Frame tone="running" meta={position(run, run.running)}>
        <Title step={run.running} />
        <RunningBody step={run.running} now={now} />
      </Frame>
    );
  }
  if (run.failed !== null) {
    const latest = run.failed.latest;
    const reason = redact || latest === null ? null : waitStepReason(latest.result);
    const after = latest === null || latest.durationMs === null ? '' : ` · after ${formatStepMs(latest.durationMs)}`;
    return (
      <Frame tone="failed" meta={`${position(run, run.failed)}${after}`}>
        <Title step={run.failed} />
        {reason !== null ? (
          <>
            <ReasonHeading reason={reason} />
            <p className="text-text-muted text-sm">{bootCodeSpec(reason.code).remedy}</p>
          </>
        ) : !redact && latest?.error ? (
          <p className="text-status-offline text-sm whitespace-pre-wrap">{latest.error}</p>
        ) : null}
        {redact && <p className="text-text-muted text-sm">{RENTER_RETRY_NOTE}</p>}
      </Frame>
    );
  }
  if (run.status === 'failed') {
    return (
      <Frame tone="failed" meta={`${run.doneCount} of ${run.steps.length} steps`}>
        <p className="font-medium">The saga failed before a step reported it</p>
        {!redact && run.outcome?.error ? <p className="text-status-offline text-sm">{run.outcome.error}</p> : null}
        {redact && <p className="text-text-muted text-sm">{RENTER_RETRY_NOTE}</p>}
      </Frame>
    );
  }
  if (run.stopped !== null) {
    return (
      <Frame tone="stopped" meta={position(run, run.stopped)}>
        <Title step={run.stopped} />
        <p className="text-text-muted text-sm">{STOPPED_FOCUS_NOTE}</p>
      </Frame>
    );
  }
  if (pendingPhoneHome) {
    return (
      <Frame tone="running" meta={`${run.doneCount} of ${run.steps.length} steps`}>
        <p className="font-medium">{WAITING_FOR_NODE_NOTE}</p>
      </Frame>
    );
  }
  if (run.status !== 'complete') {
    const note =
      run.status !== 'stopped'
        ? 'Waiting for the next step'
        : run.doneCount === 0
          ? 'The job ended before any step ran'
          : 'The job ended between steps';
    return (
      <Frame tone={run.status} meta={`${run.doneCount} of ${run.steps.length} steps`}>
        <p className="font-medium">{note}</p>
      </Frame>
    );
  }
  const repeated = run.steps.find((step) => step.executions.length > 1);
  return (
    <Frame
      tone="complete"
      meta={`${run.steps.length} of ${run.steps.length} steps${elapsed === null ? '' : ` · ${formatStepMs(Math.max(0, elapsed))}`}`}
    >
      <p className="font-medium">All steps finished</p>
      {repeated !== undefined && (
        <p className="text-text-muted flex items-center gap-1.5 text-sm">
          <TriangleAlert className="text-status-warning h-3.5 w-3.5" aria-hidden />
          {`${stepLabel(repeated)} ran ${repeated.executions.length} times.`}
        </p>
      )}
    </Frame>
  );
}
