import { Badge, type BadgeProps } from '@repo/ui/components/badge';
import { cn } from '@repo/ui/utils';
import { BOOT_CODE, bootCodeSpec, formatDuration, type BootCode } from '@repo/utils';
import { relativeTime } from '../hooks/health-copy';
import type { OnboardingState } from '../hooks/onboarding-attempt';
import { DeadlineCountdown } from './saga-step-timeline';

export type OnboardingRowState =
  | { kind: 'detected'; scannedAt: string }
  | { kind: 'enrich'; attempt: OnboardingState }
  | { kind: 'enriched'; discoveredAt: string }
  | { kind: 'ready'; validatedAt: string }
  | {
      kind: 'commissioning';
      phase: string;
      operation: string | null;
      deadlineAtMs: number | null;
      budgetMs: number | null;
      doneSteps: number;
      totalSteps: number;
    }
  | { kind: 'stalled'; operation: string | null }
  | { kind: 'commissionFailed'; code: BootCode | null; operation: string | null; error: string | null }
  | { kind: 'noServer' }
  | { kind: 'done' };

type BadgeVariant = NonNullable<BadgeProps['variant']>;

export interface RowStatus {
  label: string;
  variant: BadgeVariant;
  /** Pulses the badge; only the states that are still moving. */
  active: boolean;
  line: string;
  deadlineAtMs: number | null;
  budgetMs: number | null;
}

function status(label: string, variant: BadgeVariant, active: boolean, line: string): RowStatus {
  return { label, variant, active, line, deadlineAtMs: null, budgetMs: null };
}

function codeLine(code: BootCode): string {
  return `${code} ${bootCodeSpec(code).title}`;
}

// the word Failed never stands alone: every line here carries a code or a step name
function attemptStatus(attempt: OnboardingState): RowStatus {
  switch (attempt.kind) {
    case 'starting':
      return status('Starting', 'info', true, 'Power cycling into the discovery OS');
    case 'waiting':
      return {
        ...status('Waiting', 'info', true, attempt.operation ?? attempt.step),
        deadlineAtMs: attempt.deadlineAt,
      };
    case 'succeeded':
      return attempt.warning === null
        ? status('Enriched', 'success', false, 'Discovery facts arrived')
        : status('Enriched', 'warning', false, codeLine(attempt.warning.code));
    case 'failed':
      return status('Failed', 'destructive', false, attempt.code === null ? attempt.message : codeLine(attempt.code));
    case 'gaveUp':
      return status('Failed', 'destructive', false, codeLine(BOOT_CODE.imageDownloadFailed));
    case 'stopped':
      return status('Stopped', 'outline', false, attempt.message);
    case 'unknown':
      return status('Unknown', 'warning', false, attempt.message);
  }
}

export function rowStatus(state: OnboardingRowState, now: number): RowStatus {
  switch (state.kind) {
    case 'detected':
      return status('Detected', 'secondary', false, `Scanned ${relativeTime(state.scannedAt, now)}`);
    case 'enrich':
      return attemptStatus(state.attempt);
    case 'enriched':
      return status('Enriched', 'success', false, `Discovery facts ${relativeTime(state.discoveredAt, now)}`);
    case 'ready':
      return status('Ready', 'default', false, `Validated ${relativeTime(state.validatedAt, now)}`);
    case 'commissioning':
      if (state.deadlineAtMs === null) {
        return status(
          'Commissioning',
          'info',
          true,
          `${state.phase} · ${state.doneSteps} of ${state.totalSteps} steps`,
        );
      }
      return {
        ...status('Commissioning', 'info', true, state.operation ?? 'Wait'),
        deadlineAtMs: state.deadlineAtMs,
        budgetMs: state.budgetMs,
      };
    case 'stalled':
      return status(
        'Stalled',
        'warning',
        false,
        `Past the ${state.operation ?? 'step'} deadline with no step activity`,
      );
    case 'commissionFailed':
      return status(
        'Failed',
        'destructive',
        false,
        state.code === null
          ? `${state.operation ?? 'Commission'}: ${state.error ?? 'no detail recorded'}`
          : codeLine(state.code),
      );
    case 'noServer':
      return status('Unknown', 'warning', false, 'Job finished but no server record exists');
    case 'done':
      return status('Done', 'success', false, 'Acknowledge to move it to inventory');
  }
}

export interface OnboardingStatusCellProps {
  state: OnboardingRowState;
  /** The attempt ordinal once an earlier attempt was cancelled; above 1 the line ends with `· attempt {n}`. */
  attempt?: number;
  expanded?: boolean;
  /** Makes the cell the row's expander button. */
  onToggle?: () => void;
  now?: number;
}

export function OnboardingStatusCell({
  state,
  attempt,
  expanded = false,
  onToggle,
  now = Date.now(),
}: OnboardingStatusCellProps) {
  const row = rowStatus(state, now);
  const content = (
    <>
      <Badge variant={row.variant} className={cn(row.active && 'motion-safe:animate-pulse')}>
        {row.label}
      </Badge>
      <span className="text-muted-foreground text-xs">
        {row.line}
        {row.deadlineAtMs !== null && (
          <>
            {' · '}
            <DeadlineCountdown deadlineAtMs={row.deadlineAtMs} />
            {row.budgetMs !== null && ` of ${formatDuration(Math.round(row.budgetMs / 1000))}`}
          </>
        )}
        {attempt !== undefined && attempt > 1 && ` · attempt ${attempt}`}
      </span>
    </>
  );
  const className = 'flex flex-wrap items-center gap-2 text-left';
  if (onToggle === undefined) return <div className={className}>{content}</div>;
  return (
    <button type="button" aria-expanded={expanded} onClick={onToggle} className={cn(className, 'rounded-sm')}>
      {content}
    </button>
  );
}
