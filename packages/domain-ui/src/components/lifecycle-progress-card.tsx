import type { LifecycleJobSummary } from '@repo/api-client';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@repo/ui/components/card';
import { JobTypeBadge } from '@repo/ui/components/job-type-badge';
import { Label } from '@repo/ui/components/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@repo/ui/components/select';
import { Skeleton } from '@repo/ui/components/skeleton';
import { ListChecks } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { isForbiddenError } from '../hooks/api-errors';
import { OPEN_JOB_POLL_MS } from '../hooks/poll-intervals';
import { useJobTimeline, type JobTimelineState, type TimelineJob } from '../hooks/saga-timeline';
import { useDiagnosticsApi, type LifecycleJobsScope } from '../hooks/use-diagnostics-api';
import { formatDate, useLifecycleJobs } from './job-history-columns';
import { JobStepsPane, NO_JOB_EVENTS_ACCESS_MESSAGE } from './job-steps-pane';
import { NODE_NOT_BACK_NOTE, SagaStepFocus, WAITING_FOR_NODE_NOTE } from './saga-step-focus';

export const JOBS_PAGE = { query: { page: 1, pageSize: 20 } };
export const JOBS_UNAVAILABLE_MESSAGE = 'The lifecycle jobs could not be loaded.';

export interface LifecycleProgressCardProps {
  scope: LifecycleJobsScope;
  title: string;
  description?: string;
  /** Shown when the scope holds no job. */
  emptyText?: string;
  /** The job to open; without it the newest job in the scope opens. */
  jobId?: string;
  /** Renter view: no results, raw JSON, reasons or log links. */
  redact?: boolean;
}

export function LifecycleProgressCard({
  scope,
  title,
  description,
  emptyText = 'No lifecycle job has run yet.',
  jobId,
  redact = false,
}: LifecycleProgressCardProps) {
  const { gates } = useDiagnosticsApi();

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <ListChecks className="h-5 w-5" />
          {title}
        </CardTitle>
        {description !== undefined && <CardDescription>{description}</CardDescription>}
      </CardHeader>
      <CardContent>
        {gates.isLoading ? (
          <Skeleton className="h-40 w-full" />
        ) : (
          <LifecycleProgress scope={scope} emptyText={emptyText} jobId={jobId} redact={redact} />
        )}
      </CardContent>
    </Card>
  );
}

// mounted once the gates settle: the job binding follows them while the list query key does not
function LifecycleProgress({
  scope,
  emptyText,
  jobId,
  redact,
}: {
  scope: LifecycleJobsScope;
  emptyText: string;
  jobId: string | undefined;
  redact: boolean;
}) {
  const [pickedId, setPickedId] = useState<string | null>(null);
  const [anyInFlight, setAnyInFlight] = useState(false);
  const selectId = useId();
  const jobs = useLifecycleJobs(JOBS_PAGE, scope, { refetchInterval: anyInFlight ? OPEN_JOB_POLL_MS : false });

  useEffect(() => {
    setAnyInFlight(jobs.rows.some((row) => row.completedAt === null));
  }, [jobs.rows]);

  useEffect(() => {
    setPickedId(null);
  }, [jobId]);

  if (jobs.isPending) return <Skeleton className="h-40 w-full" />;
  if (jobs.isError) {
    return (
      <p className="text-muted-foreground text-sm">
        {isForbiddenError(jobs.error) ? NO_JOB_EVENTS_ACCESS_MESSAGE : JOBS_UNAVAILABLE_MESSAGE}
      </p>
    );
  }

  // the list arrives newest first (the server's default sort), so the first row is the current job
  const wantedId = pickedId ?? jobId;
  const selected = wantedId === undefined ? jobs.rows[0] : jobs.rows.find((row) => row.id === wantedId);
  if (selected === undefined) {
    // an attempt older than the listed page still opens by id; its summary is simply not shown
    if (jobId !== undefined && pickedId === null) return <JobProgress key={jobId} jobId={jobId} redact={redact} />;
    return <p className="text-muted-foreground text-sm">{emptyText}</p>;
  }

  return (
    <div className="space-y-4">
      <JobSummary job={selected} />
      {jobs.rows.length > 1 && (
        <div className="flex items-center gap-2">
          <Label htmlFor={selectId}>Job</Label>
          <Select value={selected.id} onValueChange={setPickedId}>
            <SelectTrigger id={selectId} className="w-72">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {jobs.rows.map((row) => (
                <SelectItem key={row.id} value={row.id}>
                  {jobLabel(row)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}
      <JobProgress
        key={selected.id}
        jobId={selected.id}
        job={{ inFlight: selected.completedAt === null, phase: selected.phase }}
        redact={redact}
      />
    </div>
  );
}

function JobSummary({ job }: { job: LifecycleJobSummary }) {
  const finished = job.completedAt === null ? null : formatDate(job.completedAt);
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
      <JobTypeBadge jobType={job.jobType} />
      <span className="text-muted-foreground">Requested {formatDate(job.createdAt)}</span>
      {finished !== null && <span className="text-muted-foreground">Finished {finished}</span>}
    </div>
  );
}

// no device id anywhere below: a renter card must not become a path to device-scoped reads
function JobProgress({ jobId, job, redact }: { jobId: string; job?: TimelineJob; redact: boolean }) {
  const state = useJobTimeline(jobId, job);
  const run = state.kind === 'ready' ? state.timeline.runs.at(-1) : undefined;
  const pendingPhoneHome = job?.phase === 'AWAITING_PHONE_HOME';
  const focus = run !== undefined && run.steps.length > 0;
  const phoneHomeNote = pendingPhoneHome && !focus ? phoneHomeNoteFor(state) : null;
  return (
    <div className="space-y-4">
      {phoneHomeNote !== null && <p className="text-sm">{phoneHomeNote}</p>}
      {focus && run !== undefined && <SagaStepFocus run={run} redact={redact} pendingPhoneHome={pendingPhoneHome} />}
      <JobStepsPane state={state} redact={redact} focusShown={focus} />
    </div>
  );
}

// The phone-home phase comes from the job row, so it holds without step events; only claim the steps finished when they were read.
function phoneHomeNoteFor(state: JobTimelineState): string | null {
  switch (state.kind) {
    case 'loading':
      return null;
    case 'ready':
      return state.eventCount > 0 ? WAITING_FOR_NODE_NOTE : NODE_NOT_BACK_NOTE;
    case 'forbidden':
    case 'error':
      return NODE_NOT_BACK_NOTE;
    default:
      state satisfies never;
      return null;
  }
}

function jobLabel(job: LifecycleJobSummary): string {
  return `${job.jobType} · ${formatDate(job.createdAt)}`;
}
