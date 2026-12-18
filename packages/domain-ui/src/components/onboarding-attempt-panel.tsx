import type {
  BootReadinessFinding,
  CommissioningBootTrailQuery,
  CommissioningBootTrailResponse,
  LifecycleJobEvent,
  LifecycleJobSummary,
} from '@repo/api-client';
import { Badge } from '@repo/ui/components/badge';
import { ClickToCopyString } from '@repo/ui/components/click-to-copy-string';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@repo/ui/components/collapsible';
import { Skeleton } from '@repo/ui/components/skeleton';
import { cn } from '@repo/ui/utils';
import {
  BOOT_CODE,
  bootCodeSpec,
  formatDuration,
  type BootCode,
  type DiscoveryFlavorReason,
  type KernelNetworkMode,
} from '@repo/utils';
import { skipToken, useQuery } from '@tanstack/react-query';
import { ChevronRight, Search } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { isForbiddenError } from '../hooks/api-errors';
import { attemptState, jobFromEvents, waitStepReason, type OnboardingState } from '../hooks/onboarding-attempt';
import { BOOT_TRAIL_POLL_MS, OPEN_JOB_POLL_MS, STEP_EVENTS_POLL_MS } from '../hooks/poll-intervals';
import { sagaJobState, useSagaTimeline } from '../hooks/saga-timeline';
import { diagnosticsKeys, useDiagnosticsApi } from '../hooks/use-diagnostics-api';
import { pxeSourceReason } from './boot-diagnostics';
import { BootFindingList } from './boot-finding-list';
import { useCanViewJobHistory, useLifecycleJobs } from './job-history-columns';
import { NO_JOB_EVENTS_ACCESS_MESSAGE } from './job-steps-pane';
import { JOBS_PAGE } from './lifecycle-progress-card';
import { SagaStepFocus } from './saga-step-focus';
import { SagaStepTimeline } from './saga-step-timeline';
import { useNow } from './step-clock';
import { OnboardingFindingLink } from './zone-boot-readiness-card';

export const TRAIL_UNAVAILABLE_MESSAGE = 'The boot trail could not be loaded.';
export const TRAIL_FORBIDDEN_MESSAGE = 'Not permitted to read the boot trail.';
export const PXE_WINDOW_NOTE = 'PXE decisions are kept 7 days';
export const CHAIN_WINDOW_NOTE = 'chain hits are kept 24 hours';
export const HANDOFF_WINDOW_NOTE = 'handoff markers are kept 24 hours';

const NO_EVENTS: LifecycleJobEvent[] = [];

const KERNEL_NETWORK_LABEL: Record<KernelNetworkMode, string> = {
  static: 'static',
  'dhcp-fallback': 'DHCP fallback',
  dhcp: 'DHCP',
};

// exhaustive over the reason enum, so a new reason fails to compile until it has a label
const FLAVOR_REASON_LABEL: Record<DiscoveryFlavorReason, string> = {
  server: 'server live OS',
  commission: 'chosen at commission',
  zone: 'zone live OS',
  platform: 'platform default',
  default: 'built-in default',
  placeholder: 'no hub record',
  'single-flavor': 'only image synced',
  'enrich-override': 'enrich choice',
  tag: 'device tag',
  'zone-tag': 'zone tag',
};
// read by string so a reason a newer zone controller records still renders as itself
const FLAVOR_REASON_LOOKUP: Partial<Record<string, string>> = FLAVOR_REASON_LABEL;

export function flavorReasonLabel(reason: string): string {
  return FLAVOR_REASON_LOOKUP[reason] ?? reason;
}

export interface OnboardingAttemptPanelProps {
  zoneId: string;
  jobId: string;
  /** The machine's PXE MAC candidates, from Redfish, in the order to try them. */
  candidateMacs: readonly string[];
  /** Findings known before the attempt started, from the zone readiness or the machine's trail. */
  findings: readonly BootReadinessFinding[];
  /** The machine's BMC address when known; the trail uses it to find the discovery-pending record. */
  bmcIp?: string | null;
  /** Whether the hub holds discovery facts for the machine; omitted when the caller cannot tell. */
  enriched?: boolean;
}

const time = (ms: number) => new Date(ms).toLocaleTimeString();

export function handoffEvidence(trail: CommissioningBootTrailResponse): string[] {
  const { pxe, chainReached, chainAtMs, readError, handoff } = trail.trail;
  if (readError !== null) return [`The boot trail could not be read: ${readError}.`];
  const subject = trail.pxeMac === null ? '' : ` from ${trail.pxeMac}`;
  const lines = [
    pxe === null
      ? `No PXE request${subject} has reached the zone controller in this window · ${PXE_WINDOW_NOTE}`
      : `marker ${pxe.outcome} at ${time(pxe.atMs)} · ${PXE_WINDOW_NOTE}`,
  ];
  if (chainReached === true) {
    const parts = [`boot script fetched${chainAtMs === null ? '' : ` at ${time(chainAtMs)}`}`];
    if (handoff.flavor !== null) {
      parts.push(
        `served the ${handoff.flavor} image${handoff.flavorReason === null ? '' : ` (${flavorReasonLabel(handoff.flavorReason)})`}`,
      );
    }
    if (handoff.kernelNetwork !== null) {
      const address = handoff.kernelIp === null ? '' : ` ${handoff.kernelIp}`;
      parts.push(`kernel network ${KERNEL_NETWORK_LABEL[handoff.kernelNetwork]}${address}`);
    }
    lines.push([...parts, CHAIN_WINDOW_NOTE].join(' · '));
  } else if (chainReached === false) {
    lines.push(`The boot script was not fetched · ${CHAIN_WINDOW_NOTE}`);
  } else {
    lines.push('The boot handoff could not be read.');
  }
  if (handoff.chainGaveUpAt !== null)
    lines.push(`iPXE gave up fetching the boot script at ${time(handoff.chainGaveUpAt)}`);
  lines.push(
    handoff.imagesFetchedAt === null ? 'no image fetch seen' : `images fetched at ${time(handoff.imagesFetchedAt)}`,
  );
  lines.push(handoff.isoFetchedAt === null ? 'no ISO fetch seen' : `ISO fetched at ${time(handoff.isoFetchedAt)}`);
  lines.push(
    `${handoff.liveContactAt === null ? 'no contact seen' : `live OS reached the zone controller at ${time(handoff.liveContactAt)}`} · ${HANDOFF_WINDOW_NOTE}`,
  );
  return lines;
}

export function decidedCode(state: OnboardingState): BootCode | null {
  switch (state.kind) {
    case 'failed':
      return state.code;
    case 'gaveUp':
      return BOOT_CODE.imageDownloadFailed;
    case 'succeeded':
      return state.warning?.code ?? null;
    case 'starting':
    case 'waiting':
    case 'stopped':
    case 'unknown':
      return null;
  }
}

// the trail or the zone may already carry the decided code with its prefix; otherwise the row is built from the registry
export function decidedFinding(
  state: OnboardingState,
  findings: readonly BootReadinessFinding[],
): BootReadinessFinding | null {
  const code = decidedCode(state);
  if (code === null) return null;
  const known = findings.find((finding) => finding.code === code);
  if (known !== undefined) return known;
  const message =
    state.kind === 'succeeded'
      ? (state.warning?.message ?? '')
      : state.kind === 'failed' || state.kind === 'gaveUp'
        ? state.message
        : '';
  return { code, severity: bootCodeSpec(code).severity, message, source: 'boot-trail', prefixId: null };
}

function elapsedSince(job: LifecycleJobSummary, untilMs: number): string {
  return formatDuration(Math.max(0, Math.floor((untilMs - Date.parse(job.createdAt)) / 1000)));
}

// said only what no focus block says: the state before the first step, why it stopped, or that it cannot be read
function stateLine(state: OnboardingState): string | null {
  switch (state.kind) {
    case 'starting':
      return 'Power cycling into the discovery OS';
    case 'stopped':
      return `Enrichment stopped: ${state.message}`;
    case 'failed':
    case 'gaveUp':
      return `Enrichment failed: ${state.message}`;
    case 'unknown':
      return state.message;
    case 'waiting':
    case 'succeeded':
      return null;
  }
}

function MacChips({
  candidateMacs,
  trail,
}: {
  candidateMacs: readonly string[];
  trail: CommissioningBootTrailResponse | null;
}) {
  const chosen = trail?.pxeMac ?? null;
  const others = candidateMacs.filter((mac) => mac !== chosen);
  if (chosen === null && others.length === 0) return <Badge variant="outline">unattributed</Badge>;
  return (
    <ul className="flex flex-wrap gap-1">
      {chosen !== null && (
        <li title={trail === null ? undefined : pxeSourceReason(trail.pxeMacSource)}>
          <Badge variant="outline" className="font-mono">
            {chosen} · {candidateMacs.includes(chosen) ? 'redfish' : 'discovery-pending'}
          </Badge>
        </li>
      )}
      {others.map((mac) => (
        <li key={mac}>
          <Badge variant="outline" className="font-mono">
            {mac} · redfish
          </Badge>
        </li>
      ))}
    </ul>
  );
}

function BootEvidence({
  pending,
  error,
  trail,
}: {
  pending: boolean;
  error: unknown;
  trail: CommissioningBootTrailResponse | null;
}) {
  const [open, setOpen] = useState(false);
  const lines = error !== null || trail === null ? [] : handoffEvidence(trail);
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger className="hover:bg-hover-bg/70 flex w-full items-center gap-2 rounded-sm py-1 text-left text-sm font-medium">
        <ChevronRight className={cn('h-4 w-4 transition-transform', open && 'rotate-90')} aria-hidden />
        <Search className="h-3.5 w-3.5" aria-hidden />
        {lines.length > 0 ? `Boot evidence (${lines.length})` : 'Boot evidence'}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="pt-1 pl-6">
          {pending ? (
            <Skeleton className="h-16 w-full" />
          ) : error !== null ? (
            <p className="text-muted-foreground text-sm">
              {isForbiddenError(error) ? TRAIL_FORBIDDEN_MESSAGE : TRAIL_UNAVAILABLE_MESSAGE}
            </p>
          ) : (
            <ul className="text-muted-foreground space-y-0.5 text-sm">
              {lines.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

export function OnboardingAttemptPanel({
  zoneId,
  jobId,
  candidateMacs,
  findings,
  bmcIp = null,
  enriched,
}: OnboardingAttemptPanelProps) {
  const api = useDiagnosticsApi();
  const { canView } = useCanViewJobHistory();
  const [inFlight, setInFlight] = useState(true);
  const jobs = useLifecycleJobs(JOBS_PAGE, { zoneId }, { refetchInterval: inFlight ? OPEN_JOB_POLL_MS : false });
  const eventsQuery = useQuery({
    queryKey: diagnosticsKeys.jobEvents(jobId),
    queryFn: () => api.jobEvents(jobId),
    enabled: canView,
    refetchInterval: inFlight ? STEP_EVENTS_POLL_MS : false,
  });
  const events = eventsQuery.data?.data ?? NO_EVENTS;

  // the list is one page of the zone's newest jobs: once newer ones push this job off it the last summary seen
  // stands in, and a job the page never carried is read off its own events
  const listed = jobs.rows.find((row) => row.id === jobId) ?? null;
  const lastSeen = useRef<{ jobId: string; job: LifecycleJobSummary } | null>(null);
  if (listed !== null) lastSeen.current = { jobId, job: listed };
  const remembered = lastSeen.current?.jobId === jobId ? lastSeen.current.job : null;
  const synthesized = useMemo(() => jobFromEvents(jobId, events), [jobId, events]);
  const job = listed ?? remembered ?? synthesized;

  useEffect(() => {
    setInFlight(job === null || job.completedAt === null);
  }, [job]);

  const readTrail = api.zoneBootTrail;
  const trailQuery: CommissioningBootTrailQuery = {
    macs: candidateMacs.length === 0 ? undefined : candidateMacs.join(','),
    bmcIp: bmcIp ?? undefined,
    expectedSince: job?.createdAt,
  };
  const hasSubject = candidateMacs.length > 0 || bmcIp !== null;
  const trail = useQuery({
    queryKey: diagnosticsKeys.zoneBootTrail(zoneId, trailQuery),
    queryFn: readTrail === undefined || !hasSubject ? skipToken : () => readTrail(zoneId, trailQuery),
    refetchInterval: inFlight ? BOOT_TRAIL_POLL_MS : false,
  });

  const now = useNow(inFlight);
  const state = attemptState({
    job,
    events,
    findings,
    now,
    enriched: enriched ?? null,
    unreadablePolls: Math.max(jobs.failureCount, eventsQuery.failureCount),
  });
  const timeline = useSagaTimeline(
    events,
    sagaJobState(job === null ? undefined : { inFlight: job.completedAt === null, phase: job.phase }),
  );
  const run = timeline.runs.at(-1) ?? null;
  const failedLatest = run?.failed?.latest ?? null;
  const statedCode = failedLatest === null ? null : (waitStepReason(failedLatest.result)?.code ?? null);
  const finding = decidedFinding(state, findings);
  const knownBeforeStart = finding === null ? findings.filter((candidate) => candidate.severity === 'error') : [];
  const endedAtMs = job?.completedAt === null || job === null ? now : Date.parse(job.completedAt);
  const line =
    run === null || state.kind === 'unknown' || (state.kind === 'stopped' && run.failed === null)
      ? stateLine(state)
      : null;

  return (
    // a table cell host sets nowrap through truncate, and white-space inherits into the panel's prose
    <section className="space-y-4 whitespace-normal" aria-label={`Attempt ${jobId.slice(0, 8)}`}>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span>Attempt</span>
        <ClickToCopyString value={jobId} displayValue={jobId.slice(0, 8)} className="text-xs" />
        {job !== null && (
          <span className="text-muted-foreground">
            {`· started ${time(Date.parse(job.createdAt))} · ${elapsedSince(job, endedAtMs)}`}
          </span>
        )}
        <MacChips candidateMacs={candidateMacs} trail={trail.data ?? null} />
      </div>

      {line !== null && (
        <p aria-live="polite" className="text-sm font-medium">
          {line}
        </p>
      )}

      {!canView ? (
        <p className="text-muted-foreground text-sm">{NO_JOB_EVENTS_ACCESS_MESSAGE}</p>
      ) : eventsQuery.isPending ? (
        <Skeleton className="h-40 w-full" />
      ) : run !== null ? (
        <div className="space-y-4">
          <SagaStepFocus run={run} />
          <SagaStepTimeline timeline={timeline} focusShown />
        </div>
      ) : null}

      {finding !== null && finding.code !== statedCode && (
        <BootFindingList
          findings={[finding]}
          bootExpected={null}
          canOpenPrefix={api.gates.can('prefix.open')}
          emptyText=""
          linkFor={(item) => <OnboardingFindingLink finding={item} zoneId={zoneId} />}
        />
      )}
      {knownBeforeStart.length > 0 && (
        <section>
          <h4 className="mb-1 text-sm font-medium">Known before start</h4>
          <BootFindingList
            findings={knownBeforeStart}
            bootExpected={null}
            canOpenPrefix={api.gates.can('prefix.open')}
            emptyText=""
            linkFor={(item) => <OnboardingFindingLink finding={item} zoneId={zoneId} />}
          />
        </section>
      )}

      {readTrail !== undefined && hasSubject && (
        <BootEvidence pending={trail.isPending} error={trail.isError ? trail.error : null} trail={trail.data ?? null} />
      )}
    </section>
  );
}
