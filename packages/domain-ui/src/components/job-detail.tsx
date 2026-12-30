import type { DeviceJob, LifecycleJobSummary } from '@repo/api-client';
import { Button } from '@repo/ui/components/button';
import { ClickToCopyString } from '@repo/ui/components/click-to-copy-string';
import { Skeleton } from '@repo/ui/components/skeleton';
import { SplitPane } from '@repo/ui/components/split-pane';
import { cn } from '@repo/ui/utils';
import type { SagaTimelineFold, TimelineStep } from '@repo/utils';
import { PanelBottomClose } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { useJobTimeline, type JobTimelineState } from '../hooks/saga-timeline';
import { useDiagnosticsApi } from '../hooks/use-diagnostics-api';
import { useSolLogTail } from '../hooks/use-sol-log-tail';
import { formatDate, JobKindBadge, PENDING_PHASES, PhaseBadge } from './job-history-columns';
import { JobOutputPane, LINK_HINT } from './job-output-pane';
import { JobStepsPane, STEPS_SCROLLER_CLASS } from './job-steps-pane';
import { logTimestampMs, type LogFocus, type LogWindow } from './log-stream-view';
import { stepLabel } from './saga-step-row';
import { SagaTimelineOverview } from './saga-timeline-overview';
import { SerialConsole, type SerialMode, type SerialTail } from './serial-console';
import { useNow } from './step-clock';

export interface JobRef {
  id: string;
  jobType: string;
  phase: string;
  createdAt: string;
  completedAt: string | null;
  error: string | null;
  inFlight: boolean;
  rescue?: LifecycleJobSummary['rescue'];
}

// device jobs carry either an engine phase or a legacy Job status; anything unrecognized reads as finished
const OTHER_OPEN_STATUSES = new Set(['REQUESTED', 'AUTHORIZING', 'SCHEDULED', 'DEFERRED', 'Pending', 'InProgress']);

export function jobRefFromSummary(job: LifecycleJobSummary): JobRef {
  return {
    id: job.id,
    jobType: job.jobType,
    phase: job.phase,
    createdAt: job.createdAt,
    completedAt: job.completedAt,
    error: job.error,
    inFlight: job.completedAt === null,
    rescue: job.rescue,
  };
}

export function jobRefFromDeviceJob(job: DeviceJob): JobRef {
  return {
    id: job.id,
    jobType: job.jobType,
    phase: job.status,
    createdAt: job.createdAt,
    completedAt: null,
    error: job.error,
    inFlight: PENDING_PHASES.has(job.status) || OTHER_OPEN_STATUSES.has(job.status),
  };
}

interface JobDetailProps {
  jobId: string;
  deviceId: string | null;
  job?: JobRef;
  footer?: ReactNode;
  /** Fill the parent's height and let the steps and logs panes scroll on their own instead of growing the page. */
  fill?: boolean;
  /** Render the timeline overview and the output pane; false keeps the header and the steps in one column. */
  logs?: boolean;
}

// the zone controller flushes log lines in batches, so a window reaches a little past each execution
const LINK_LEAD_MS = 500;
const LINK_TRAIL_MS = 1_000;
const STEPS_WIDTH_KEY = 'job-detail-steps-width';
const DEFAULT_STEPS_WIDTH = 480;

function linkWindows(step: TimelineStep, now: number): LogWindow[] {
  return step.executions.map((execution) => ({
    fromMs: Date.parse(execution.startedAt) - LINK_LEAD_MS,
    toMs: (execution.endedAt === null ? now : Date.parse(execution.endedAt)) + LINK_TRAIL_MS,
  }));
}

function findStep(timeline: SagaTimelineFold, key: string): TimelineStep | null {
  return timeline.runs.flatMap((run) => run.steps).find((step) => step.key === key) ?? null;
}

// the log follows the running, failed or stopped step until the viewer picks one or clears the link
function linkedStep(timeline: SagaTimelineFold, picked: string | null | undefined): TimelineStep | null {
  if (picked !== undefined) return picked === null ? null : findStep(timeline, picked);
  const run = timeline.runs.at(-1);
  return run === undefined ? null : (run.running ?? run.failed ?? run.stopped);
}

function readStepsWidth(): number {
  try {
    const value = Number.parseInt(localStorage.getItem(STEPS_WIDTH_KEY) ?? '', 10);
    return Number.isFinite(value) ? value : DEFAULT_STEPS_WIDTH;
  } catch {
    return DEFAULT_STEPS_WIDTH;
  }
}

function storeStepsWidth(width: number): void {
  try {
    localStorage.setItem(STEPS_WIDTH_KEY, String(width));
  } catch (error) {
    console.info('Failed to persist the steps width', error);
  }
}

// the hub fails the job with the step's own error; the failed step already states it
function statedByTimeline(state: JobTimelineState, error: string): boolean {
  return state.kind === 'ready' && state.timeline.runs.some((run) => run.failed?.latest?.error === error);
}

export function JobDetail({ jobId, deviceId, job, footer, fill = false, logs = true }: JobDetailProps) {
  const state = useJobTimeline(jobId, job);

  return (
    <div className={cn('flex flex-col gap-4', fill && 'h-full min-h-0')}>
      <div className="flex flex-wrap items-center gap-2">
        {job && <JobKindBadge jobType={job.jobType} rescue={job.rescue} />}
        <ClickToCopyString value={jobId} className="font-mono text-xs" />
        {job && <PhaseBadge phase={job.phase} />}
        {job && (
          <span className="text-muted-foreground text-xs">
            Requested {formatDate(job.createdAt)}
            {job.completedAt !== null ? ` · Completed ${formatDate(job.completedAt)}` : ''}
          </span>
        )}
      </div>
      {job?.error && !statedByTimeline(state, job.error) && (
        <p className="text-status-offline text-sm whitespace-pre-wrap">{job.error}</p>
      )}
      {logs ? (
        <JobWorkspace jobId={jobId} deviceId={deviceId} inFlight={job?.inFlight ?? false} state={state} fill={fill} />
      ) : (
        <JobStepsPane state={state} />
      )}
      {footer}
    </div>
  );
}

interface WorkspaceProps {
  jobId: string;
  deviceId: string | null;
  inFlight: boolean;
  state: JobTimelineState;
  fill: boolean;
}

// gated once here so the access message renders once for both outputs
function JobWorkspace(props: WorkspaceProps) {
  const { gates } = useDiagnosticsApi();
  if (gates.isLoading) return <Skeleton className="h-40 w-full" />;
  const logsAllowed = gates.can('job-logs.access');
  if (!logsAllowed || props.deviceId === null)
    return <Workspace {...props} logsAllowed={logsAllowed} serialTail={null} />;
  return <SerialWorkspace {...props} deviceId={props.deviceId} />;
}

function SerialWorkspace(props: WorkspaceProps & { deviceId: string }) {
  const serialTail = useSolLogTail(props.deviceId, props.jobId, props.inFlight);
  return <Workspace {...props} logsAllowed serialTail={serialTail} />;
}

function Workspace({
  jobId,
  inFlight,
  state,
  fill,
  logsAllowed,
  serialTail,
}: WorkspaceProps & { logsAllowed: boolean; serialTail: SerialTail | null }) {
  const [picked, setPicked] = useState<string | null | undefined>(undefined);
  const [docked, setDocked] = useState(false);
  const [serialMode, setSerialMode] = useState<SerialMode>('live');
  const [stepsWidth] = useState(readStepsWidth);
  const timeline = state.kind === 'ready' ? state.timeline : null;
  const now = useNow(timeline?.runs.some((run) => run.status === 'running') ?? false);
  const linked = timeline === null ? null : linkedStep(timeline, picked);
  const focus: LogFocus | undefined =
    linked === null
      ? undefined
      : {
          label: stepLabel(linked),
          windows: linkWindows(linked, now),
          live: linked.status === 'running' || linked.status === 'waiting',
          onClear: () => setPicked(null),
        };
  const runs = timeline?.runs ?? [];
  const run = runs.find((candidate) => linked !== null && candidate.steps.includes(linked)) ?? runs.at(-1) ?? null;
  const serialLines = serialTail?.entries;
  const serialTimes = useMemo(() => serialLines?.map((line) => logTimestampMs(line.timestamp)), [serialLines]);

  return (
    <div className={cn('@container flex flex-col gap-4', fill && 'min-h-0 flex-1')}>
      {run !== null && (
        <SagaTimelineOverview
          run={run}
          now={now}
          serialTimes={serialTimes}
          selectedStepKey={linked?.key ?? null}
          onSelectStep={setPicked}
        />
      )}
      <SplitPane
        className={cn(fill && 'min-h-0 flex-1')}
        stackBelow="@4xl"
        defaultPrimaryWidth={stepsWidth}
        minPrimaryWidth={320}
        // the panes first sit side by side at 56 rem (896 px), so a wider steps pane would squeeze the output
        maxPrimaryWidth={560}
        onPrimaryWidthChange={storeStepsWidth}
        handleLabel="Resize steps and output"
        primary={
          <section aria-label="Steps" className={cn('min-w-0', fill && STEPS_SCROLLER_CLASS)}>
            <JobStepsPane state={state} selectedStepKey={linked?.key ?? null} onSelectStep={setPicked} />
          </section>
        }
        secondary={
          <section aria-label="Output" className={cn('flex min-w-0 flex-col', fill && 'h-full min-h-0')}>
            <JobOutputPane
              jobId={jobId}
              inFlight={inFlight}
              fill={fill}
              logsAllowed={logsAllowed}
              serialTail={serialTail}
              serialMode={serialMode}
              onSerialModeChange={setSerialMode}
              focus={focus}
              docked={docked}
              onDock={() => setDocked(true)}
            />
          </section>
        }
      />
      {docked && serialTail !== null && (
        <section aria-label="Serial console" className="border-border-dim h-72 border-t pt-3">
          <SerialConsole
            tail={serialTail}
            mode={serialMode}
            onModeChange={setSerialMode}
            focus={focus}
            linkHint={LINK_HINT}
            fill
            actions={
              <Button type="button" variant="ghost" size="sm" onClick={() => setDocked(false)}>
                <PanelBottomClose className="mr-1 h-3.5 w-3.5" aria-hidden />
                Undock
              </Button>
            }
          />
        </section>
      )}
    </div>
  );
}
