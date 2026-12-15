import type { CommissioningProgressItem, SagaStep, ScannedDevice } from '@repo/api-client';
import { BOOT_CODE_LIST, type BootCode } from '@repo/utils';
import { z } from 'zod';
import type { OnboardingState } from '../../hooks/onboarding-attempt';
import { rowStatus, type OnboardingRowState } from '../onboarding-status-cell';

import {
  buildPhases,
  lastFailedStep,
  lastRunningStep,
  PHASE_TITLES,
  type CommissioningStatus,
  type SortCol,
} from './model';
import type { StageId } from './search';

export type UnifiedRow =
  | {
      kind: 'scanned';
      key: string;
      device: ScannedDevice;
      state: OnboardingRowState;
      attemptId: string | null;
    }
  | {
      kind: 'progress';
      key: string;
      item: CommissioningProgressItem;
      status: CommissioningStatus;
      state: OnboardingRowState;
    };

export interface ScannedRowFacts {
  device: ScannedDevice;
  attempt: OnboardingState | null;
  /** When the attempt's job settled, for the discovery-facts time; null while it runs or without an attempt. */
  attemptEndedAt: string | null;
  validatedAt: string | null;
  scannedAt: string;
}

export function scannedRowState({
  device,
  attempt,
  attemptEndedAt,
  validatedAt,
  scannedAt,
}: ScannedRowFacts): OnboardingRowState {
  if (attempt !== null) {
    if (attempt.kind !== 'succeeded') return { kind: 'enrich', attempt };
    // a warning stays on the row until the operator validates past it; unreadable facts leave the attempt's verdict standing
    if (attempt.warning !== null && validatedAt === null) return { kind: 'enrich', attempt };
    if (!device.enriched) return { kind: 'enrich', attempt };
  }
  if (device.enriched && validatedAt !== null) return { kind: 'ready', validatedAt };
  if (device.enriched) return { kind: 'enriched', discoveredAt: attemptEndedAt ?? scannedAt };
  return { kind: 'detected', scannedAt };
}

const BootCodeSchema = z.enum(BOOT_CODE_LIST);

/** The boot code a failed step named in its error text, for example `PXE-117 (network): ...`. */
export function bootCodeInText(text: string | null): BootCode | null {
  const match = text?.match(/(?:PXE|ONB)-\d+/);
  if (!match) return null;
  const parsed = BootCodeSchema.safeParse(match[0]);
  return parsed.success ? parsed.data : null;
}

/** The structured reason a decided wait left in its result wins; plans written before it carry the code in text only. */
export function failedStepCode(step: SagaStep | null): BootCode | null {
  const fromReason = BootCodeSchema.safeParse(step?.reason?.code);
  if (fromReason.success) return fromReason.data;
  return bootCodeInText(step?.error ?? null);
}

// what a row shows between the commission click and the hub's first progress report
export const PENDING_COMMISSION_STATE: OnboardingRowState = {
  kind: 'commissioning',
  phase: 'Starting',
  operation: null,
  deadlineAtMs: null,
  budgetMs: null,
  doneSteps: 0,
  totalSteps: 0,
};

export function commissionRowState(item: CommissioningProgressItem, status: CommissioningStatus): OnboardingRowState {
  switch (status) {
    case 'Done':
      return { kind: 'done' };
    case 'NoServer':
      return { kind: 'noServer' };
    case 'Failed': {
      const failed = lastFailedStep(item.sagaSteps);
      return {
        kind: 'commissionFailed',
        code: failedStepCode(failed),
        operation: failed?.operation ?? null,
        error: failed?.error ?? null,
      };
    }
    case 'Stalled':
      return { kind: 'stalled', operation: lastRunningStep(item.sagaSteps)?.operation ?? null };
    case 'InProgress': {
      const running = lastRunningStep(item.sagaSteps);
      const phaseKey = running?.phase ?? item.sagaSteps[item.sagaSteps.length - 1]?.phase ?? 'commission';
      const phase = buildPhases(item, status).find((candidate) => candidate.key === phaseKey);
      const startedAt = running?.startedAt === null || running === null ? null : Date.parse(running.startedAt);
      const deadlineAtMs = running?.deadlineAtMs ?? null;
      return {
        kind: 'commissioning',
        phase: PHASE_TITLES[phaseKey] ?? phaseKey,
        operation: running?.operation ?? null,
        deadlineAtMs,
        // the progress step carries the deadline the zone controller published and its own start, so the budget is their distance
        budgetMs: deadlineAtMs !== null && startedAt !== null ? deadlineAtMs - startedAt : null,
        doneSteps: phase?.items.filter((step) => step.status === 'complete').length ?? 0,
        totalSteps: phase?.items.length ?? 0,
      };
    }
  }
}

function attemptStage(attempt: OnboardingState): StageId {
  switch (attempt.kind) {
    case 'starting':
    case 'waiting':
      return 'waiting';
    case 'succeeded':
      return attempt.warning === null ? 'enriched' : 'attention';
    case 'failed':
    case 'gaveUp':
    case 'unknown':
      return 'attention';
    // a cancel or the reaper stopped the attempt; nothing went wrong, so the row waits where the scan left it
    case 'stopped':
      return 'scanned';
  }
}

// the six strip chips partition the rows: every row lands in exactly one
export function stageOf(state: OnboardingRowState): StageId {
  switch (state.kind) {
    case 'detected':
      return 'scanned';
    case 'enrich':
      return attemptStage(state.attempt);
    case 'enriched':
    case 'ready':
      return 'enriched';
    case 'commissioning':
      return 'commissioning';
    case 'stalled':
    case 'commissionFailed':
    case 'noServer':
      return 'attention';
    case 'done':
      return 'done';
  }
}

export function countByStage(rows: readonly UnifiedRow[]): Record<StageId, number> {
  const counts: Record<StageId, number> = {
    scanned: 0,
    waiting: 0,
    enriched: 0,
    attention: 0,
    commissioning: 0,
    done: 0,
  };
  for (const row of rows) counts[stageOf(row.state)] += 1;
  return counts;
}

export function isAttemptInFlight(attempt: OnboardingState | null): boolean {
  if (attempt === null) return false;
  return (
    attempt.kind === 'starting' || attempt.kind === 'waiting' || (attempt.kind === 'unknown' && attempt.stillRunning)
  );
}

export function rowSortValue(row: UnifiedRow, col: SortCol, now: number): string {
  if (col === 'status') return rowStatus(row.state, now).label;
  if (row.kind === 'scanned') {
    const d = row.device;
    switch (col) {
      case 'bmcMac':
        return d.bmcMac || '';
      case 'bmcIp':
        return d.bmcIp || '';
      case 'nicMac':
        return d.nicMac || '';
      case 'serial':
        return d.serial || '';
      case 'manufacturer':
        return d.manufacturer || '';
    }
  }
  const item = row.item;
  switch (col) {
    case 'bmcMac':
      return item.bmcMac || '';
    case 'bmcIp':
      return item.bmcIp || '';
    case 'nicMac':
      return item.nicMac || '';
    case 'serial':
      return item.serial || '';
    case 'manufacturer':
      return '';
  }
}
