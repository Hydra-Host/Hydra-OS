import { JobType, LifecycleJobPhase } from '@repo/database/enums';
import { SAGA_PLAN_STEP_NAME, type SagaPlanManifest } from '@repo/utils';
import { z } from 'zod';
import { PaginationQuerySchema } from './pagination';
import { zodEnumFromPrisma } from './prisma-enum';

export const LifecycleJobKindSchema = zodEnumFromPrisma(JobType).describe('Kind of lifecycle operation a job performs');

export const LifecycleJobPhaseSchema = zodEnumFromPrisma(LifecycleJobPhase).describe(
  'Engine state-machine phase of a lifecycle job',
);

export const LifecycleJobSummarySchema = z.object({
  id: z.string().uuid().describe('Lifecycle job identifier — the plan_id correlation key sent to zone controllers'),
  jobType: LifecycleJobKindSchema.describe('Kind of lifecycle operation'),
  phase: LifecycleJobPhaseSchema.describe('Current engine state-machine phase'),
  deviceId: z.string().nullable().describe('Target device id'),
  deploymentId: z.string().nullable().describe('Deployment the job acted on, when applicable'),
  source: z.string().describe('How the job was requested (UI, API, DEVICE, ...)'),
  performedBy: z.string().nullable().describe('User id that requested the job, when known'),
  error: z.string().nullable().describe('Failure summary for FAILED/ABORTED jobs'),
  rescue: z
    .enum(['enter', 'exit'])
    .optional()
    .describe(
      "Rescue toggle a Reboot job carries: 'enter' boots the rescue OS, 'exit' the deployed OS; absent for a plain reboot and every other kind",
    ),
  createdAt: z.string().describe('ISO 8601 timestamp when the job was requested'),
  completedAt: z
    .string()
    .nullable()
    .describe('ISO 8601 timestamp when the job reached a terminal phase; null while in flight'),
});

export type LifecycleJobSummary = z.infer<typeof LifecycleJobSummarySchema>;

export const ListLifecycleJobsQuerySchema = PaginationQuerySchema.extend({
  deviceId: z.string().uuid().optional().describe('Filter jobs to a single device'),
  deploymentId: z.string().uuid().optional().describe('Filter jobs to a single deployment'),
});

export type ListLifecycleJobsQuery = z.infer<typeof ListLifecycleJobsQuerySchema>;

export const LIFECYCLE_JOB_EVENT_CAP = 500;

export const LifecycleJobEventWarningSchema = z.object({
  code: z.string().describe('Machine-readable finding code, for example PXE-117'),
  message: z.string().describe('Operator-facing sentence the zone controller attached to the finding'),
});
export type LifecycleJobEventWarning = z.infer<typeof LifecycleJobEventWarningSchema>;

export const LifecycleJobEventSchema = z.object({
  id: z.string().describe('Event row id'),
  sagaName: z.string().describe('Zone controller saga that produced the event, for example provision or power_on'),
  stepName: z
    .string()
    .describe("Step inside the saga; '(saga)' for the completion row, 'phone_home' for the hub-stamped phone-home row"),
  operation: z
    .string()
    .nullable()
    .describe(
      "The zone controller's label for the step, for example 'Disable OS boot options'; null when the row carries none, such as the saga completion row or a row recorded before the label was carried",
    ),
  eventType: z
    .string()
    .describe(
      'Zone controller event kind such as job_started, job_completed, job_failed; hub-stamped rows use power_watchdog, stuck_sweep, phone_home, plan_cancel',
    ),
  status: z.string().describe('Step outcome the zone controller reported, for example complete or failed'),
  result: z
    .unknown()
    .nullable()
    .describe('Redacted step result. Keys that look like secrets are removed and the payload is capped at 16 KiB'),
  error: z.string().nullable().describe('Error text the zone controller reported for a failed step'),
  attempt: z.number().int().nonnegative().describe('Retry ordinal of the step; the only retry trace the hub holds'),
  deadlineAtMs: z
    .number()
    .int()
    .nullable()
    .describe(
      'Unix epoch in milliseconds by which the zone controller expects a running wait step to finish; null when the step carries no deadline',
    ),
  warning: LifecycleJobEventWarningSchema.nullable().describe(
    'Non-fatal finding the zone controller attached to the step; null when it reported none',
  ),
  occurredAt: z
    .string()
    .describe('Event clock, ISO 8601. Zone controller time for zone controller rows, hub time for hub-stamped rows'),
  recordedAt: z.string().describe('Hub ingest clock, ISO 8601'),
  origin: z
    .enum(['bridge', 'hub'])
    .describe(
      "'hub' for rows the engine stamped itself (power_watchdog, stuck_sweep, phone_home, plan_cancel); the zone controller otherwise",
    ),
});
export type LifecycleJobEvent = z.infer<typeof LifecycleJobEventSchema>;

export const LifecycleJobEventsResponseSchema = z.object({
  data: z.array(LifecycleJobEventSchema).describe('Events oldest first'),
  meta: z.object({
    truncated: z.boolean().describe('True when the job holds more events than the cap; the newest are omitted'),
    cap: z.number().int().describe('Maximum events one response carries'),
  }),
});
export type LifecycleJobEventsResponse = z.infer<typeof LifecycleJobEventsResponseSchema>;

export const SagaPlanManifestSchema = z
  .object({
    steps: z
      .array(
        z.object({
          step_name: z.string().describe('Step name as the zone controller plan declares it'),
          operation: z
            .string()
            .nullable()
            .describe("The zone controller's label for the step; null when it declares none"),
          group: z
            .string()
            .nullable()
            .describe('Timeline group id the step renders under, for example power_cycle; null when it declares none'),
        }),
      )
      .describe('Every step of the plan in run order'),
  })
  .describe(
    `Result of the ${SAGA_PLAN_STEP_NAME} running row: the steps the zone controller plans to run`,
  ) satisfies z.ZodType<SagaPlanManifest>;

export function parseSagaPlanManifest(result: unknown): SagaPlanManifest | null {
  const parsed = SagaPlanManifestSchema.safeParse(result);
  return parsed.success ? parsed.data : null;
}
