import {
  LifecycleJobEventWarningSchema,
  parseSagaPlanManifest,
  type LifecycleJobEvent as LifecycleJobEventDto,
  type LifecycleJobSummary,
} from '@repo/api-client';
import { JobType, type LifecycleJob, type LifecycleJobEvent } from '@repo/database';
import { isSagaPlanManifestRow, redactPayload } from '@repo/utils';
import { z } from 'zod';
import { HUB_STAMPED_EVENT_TYPES } from './lifecycle-hub-events';
import { LifecycleJobRecord } from './lifecycle-job.record';
import { TERMINAL_PHASES } from './lifecycle-state.machine';

// reads only the rescue marker of the Reboot payload the rescue toggles write (RescueBootTargetSchema in apps/api)
const RescueMarkerSchema = z.object({ rescue: z.object({ layerId: z.string().nullable() }) });

function rescueToggle(row: LifecycleJob): NonNullable<LifecycleJobSummary['rescue']> | undefined {
  if (row.jobType !== JobType.Reboot) return undefined;
  const parsed = RescueMarkerSchema.safeParse(row.payload);
  if (!parsed.success) return undefined;
  return parsed.data.rescue.layerId ? 'enter' : 'exit';
}

export function toLifecycleJobSummary(row: LifecycleJob): LifecycleJobSummary {
  const rescue = rescueToggle(row);
  return {
    id: row.id,
    jobType: row.jobType,
    phase: row.phase,
    deviceId: row.deviceId,
    deploymentId: row.deploymentId,
    source: row.source,
    performedBy: row.performedBy,
    error: row.error,
    ...(rescue ? { rescue } : {}),
    createdAt: row.createdAt.toISOString(),
    completedAt: TERMINAL_PHASES.has(row.phase) ? row.updatedAt.toISOString() : null,
  };
}

export function toLifecycleJobEvent(row: LifecycleJobEvent): LifecycleJobEventDto {
  return {
    id: row.id,
    sagaName: row.sagaName,
    stepName: row.stepName,
    operation: row.operation,
    eventType: row.eventType,
    status: row.status,
    result: redactPayload(row.result),
    error: row.error,
    attempt: row.attempt,
    deadlineAtMs: row.deadlineAt?.getTime() ?? null,
    warning: presentWarning(row.warning),
    occurredAt: row.occurredAt.toISOString(),
    recordedAt: row.recordedAt.toISOString(),
    origin: HUB_STAMPED_EVENT_TYPES.has(row.eventType) ? 'hub' : 'bridge',
  };
}

// the column is only written through the typed appendEvent, so a row the schema rejects is corrupt; present it as no warning rather than fail the whole page
function presentWarning(value: LifecycleJobEvent['warning']): LifecycleJobEventDto['warning'] {
  const parsed = LifecycleJobEventWarningSchema.nullable().safeParse(value);
  return parsed.success ? parsed.data : null;
}

export async function readJobEvents(
  jobId: string,
  cap: number,
): Promise<{ events: LifecycleJobEventDto[]; truncated: boolean }> {
  // one past the cap, so a full page is distinguishable from a job with exactly that many events
  const rows = await LifecycleJobRecord.listEventsUnscoped(jobId, cap + 1);
  return { events: rows.slice(0, cap).map(toLifecycleJobEvent), truncated: rows.length > cap };
}

/** The renter's view of a job, named field by field so a new schema field fails to compile until classified. */
export function toCustomerJobSummary(summary: LifecycleJobSummary): LifecycleJobSummary {
  return {
    id: summary.id,
    jobType: summary.jobType,
    phase: summary.phase,
    deviceId: summary.deviceId,
    deploymentId: summary.deploymentId,
    source: summary.source,
    performedBy: null,
    error: null,
    rescue: summary.rescue,
    createdAt: summary.createdAt,
    completedAt: summary.completedAt,
  };
}

/** The renter's view of a step: results, zone controller errors and zone controller warnings carry hardware and network detail. */
export function toCustomerJobEvent(event: LifecycleJobEventDto): LifecycleJobEventDto {
  return {
    id: event.id,
    sagaName: event.sagaName,
    stepName: event.stepName,
    operation: event.operation,
    eventType: event.eventType,
    status: event.status,
    result: isSagaPlanManifestRow(event.stepName, event.status) ? parseSagaPlanManifest(event.result) : null,
    error: null,
    attempt: event.attempt,
    deadlineAtMs: event.deadlineAtMs,
    warning: null,
    occurredAt: event.occurredAt,
    recordedAt: event.recordedAt,
    origin: event.origin,
  };
}
