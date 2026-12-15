import { z } from 'zod';

export const ZoneControllerDeployStepStatusSchema = z
  .enum(['ok', 'error', 'skipped'])
  .describe('Outcome of a single deploy step (validate, plan, or submit)');

export type ZoneControllerDeployStepStatus = z.infer<typeof ZoneControllerDeployStepStatusSchema>;

export const ZoneControllerDeployValidateResultSchema = z.object({
  status: ZoneControllerDeployStepStatusSchema.describe('Outcome of the Nomad job validation step'),
  errors: z.array(z.string()).optional().describe('Nomad validation errors, if any'),
  warnings: z.string().nullable().optional().describe('Nomad validation warnings, null if none'),
});

export type ZoneControllerDeployValidateResult = z.infer<typeof ZoneControllerDeployValidateResultSchema>;

export const ZoneControllerDeployPlanResultSchema = z.object({
  status: ZoneControllerDeployStepStatusSchema.describe('Outcome of the Nomad plan step'),
  error: z.string().nullable().optional().describe('Error message if the plan step failed, null otherwise'),
  diffSummary: z
    .string()
    .nullable()
    .optional()
    .describe('Human-readable plan diff summary (e.g. "2 task groups created, 1 updated"), null if unavailable'),
  failedPlacements: z.boolean().describe('True if the plan reported FailedTGAllocs (placement could not be satisfied)'),
  warnings: z.string().nullable().optional().describe('Nomad plan warnings, null if none'),
});

export type ZoneControllerDeployPlanResult = z.infer<typeof ZoneControllerDeployPlanResultSchema>;

export const ZoneControllerDeploySubmitResultSchema = z.object({
  status: ZoneControllerDeployStepStatusSchema.describe('Outcome of the Nomad job submission step'),
  error: z.string().nullable().optional().describe('Error message if submission failed, null otherwise'),
  evalId: z.string().nullable().describe('Nomad evaluation ID on success, null if not submitted'),
  jobId: z.string().nullable().describe('Registered Nomad job ID, null if not submitted'),
});

export type ZoneControllerDeploySubmitResult = z.infer<typeof ZoneControllerDeploySubmitResultSchema>;

export const ZoneControllerStartupStageSchema = z
  .enum(['submitted', 'scheduling', 'placed', 'starting', 'running', 'failed', 'timed_out'])
  .describe('Current lifecycle stage of the zone controller job startup as observed by the status poll');

export type ZoneControllerStartupStage = z.infer<typeof ZoneControllerStartupStageSchema>;

export const ZoneControllerStartupTaskStatusSchema = z.object({
  task: z.string().describe('Name of the Nomad task'),
  taskGroup: z.string().describe('Name of the Nomad task group the task belongs to'),
  allocId: z.string().describe('ID of the allocation the task ran in'),
  state: z.string().describe('Raw Nomad task state (e.g. "running", "pending", "dead")'),
  startedAt: z.string().nullable().describe('ISO 8601 timestamp when the task started, null if not yet started'),
  failed: z.boolean().describe('True if the task has entered a failed state'),
  failureReason: z
    .string()
    .nullable()
    .optional()
    .describe("Reason from the task's last failing event DisplayMessage, null if not failed"),
});

export type ZoneControllerStartupTaskStatus = z.infer<typeof ZoneControllerStartupTaskStatusSchema>;

export const ZoneControllerStartupStatusSchema = z.object({
  stage: ZoneControllerStartupStageSchema.describe('Current lifecycle stage of the zone controller job startup'),
  done: z.boolean().describe('True once polling has reached a terminal verdict'),
  ok: z
    .boolean()
    .nullable()
    .describe('True if the job started cleanly, false if it failed, null while still in progress'),
  tasks: z.array(ZoneControllerStartupTaskStatusSchema).describe('Per-task status snapshot from the latest poll'),
  failures: z.array(z.string()).describe('Human-readable failure reasons collected during startup'),
  softTimeoutReached: z
    .boolean()
    .describe(
      'True once the soft timeout (~60s) has elapsed without a terminal verdict; drives the "taking longer than usual" wait/investigate prompt in the UI',
    ),
  message: z
    .string()
    .nullable()
    .optional()
    .describe('Optional status note (e.g. "taking longer than usual"), null if none'),
});

export type ZoneControllerStartupStatus = z.infer<typeof ZoneControllerStartupStatusSchema>;

export const ZoneControllerZoneDeployResultSchema = z.object({
  zoneId: z.string().describe('Zone ID that was targeted by the deploy'),
  operation: z.string().describe('Deploy operation performed (bootstrap | services | etc.)'),
  status: z.enum(['success', 'failed', 'pending']).describe('Overall per-zone deploy outcome'),
  validate: ZoneControllerDeployValidateResultSchema.describe('Result of the Nomad validation step'),
  plan: ZoneControllerDeployPlanResultSchema.describe('Result of the Nomad plan step'),
  submit: ZoneControllerDeploySubmitResultSchema.describe('Result of the Nomad job submission step'),
  submittedAt: z
    .string()
    .nullable()
    .describe('ISO 8601 timestamp when the job was submitted to Nomad, null if submission was not reached'),
  startup: ZoneControllerStartupStatusSchema.nullable()
    .optional()
    .describe('Startup status populated by the later status poll, null if not yet observed'),
  sharedVariableChangedKeys: z
    .array(z.string())
    .optional()
    .describe(
      'Key names this deploy changed in the shared bridge env Variable; present only when the merge rewrote it, and then every zone bridge-services job re-renders (names only, never values)',
    ),
});

export type ZoneControllerZoneDeployResult = z.infer<typeof ZoneControllerZoneDeployResultSchema>;

export const ZoneControllerDeployResultSchema = z.object({
  total: z.number().describe('Total number of zones targeted by the deploy'),
  successful: z.number().describe('Number of zones that deployed successfully'),
  failed: z.number().describe('Number of zones that failed to deploy'),
  results: z.array(ZoneControllerZoneDeployResultSchema).describe('Per-zone deploy results'),
});

export type ZoneControllerDeployResult = z.infer<typeof ZoneControllerDeployResultSchema>;

/** @deprecated Use `ZoneControllerDeployStepStatusSchema`. */
export const BridgeDeployStepStatusSchema = ZoneControllerDeployStepStatusSchema;
/** @deprecated Use `ZoneControllerDeployStepStatus`. */
export type BridgeDeployStepStatus = ZoneControllerDeployStepStatus;
/** @deprecated Use `ZoneControllerDeployValidateResultSchema`. */
export const BridgeDeployValidateResultSchema = ZoneControllerDeployValidateResultSchema;
/** @deprecated Use `ZoneControllerDeployValidateResult`. */
export type BridgeDeployValidateResult = ZoneControllerDeployValidateResult;
/** @deprecated Use `ZoneControllerDeployPlanResultSchema`. */
export const BridgeDeployPlanResultSchema = ZoneControllerDeployPlanResultSchema;
/** @deprecated Use `ZoneControllerDeployPlanResult`. */
export type BridgeDeployPlanResult = ZoneControllerDeployPlanResult;
/** @deprecated Use `ZoneControllerDeploySubmitResultSchema`. */
export const BridgeDeploySubmitResultSchema = ZoneControllerDeploySubmitResultSchema;
/** @deprecated Use `ZoneControllerDeploySubmitResult`. */
export type BridgeDeploySubmitResult = ZoneControllerDeploySubmitResult;
/** @deprecated Use `ZoneControllerStartupStageSchema`. */
export const BridgeStartupStageSchema = ZoneControllerStartupStageSchema;
/** @deprecated Use `ZoneControllerStartupStage`. */
export type BridgeStartupStage = ZoneControllerStartupStage;
/** @deprecated Use `ZoneControllerStartupTaskStatusSchema`. */
export const BridgeStartupTaskStatusSchema = ZoneControllerStartupTaskStatusSchema;
/** @deprecated Use `ZoneControllerStartupTaskStatus`. */
export type BridgeStartupTaskStatus = ZoneControllerStartupTaskStatus;
/** @deprecated Use `ZoneControllerStartupStatusSchema`. */
export const BridgeStartupStatusSchema = ZoneControllerStartupStatusSchema;
/** @deprecated Use `ZoneControllerStartupStatus`. */
export type BridgeStartupStatus = ZoneControllerStartupStatus;
/** @deprecated Use `ZoneControllerZoneDeployResultSchema`. */
export const BridgeZoneDeployResultSchema = ZoneControllerZoneDeployResultSchema;
/** @deprecated Use `ZoneControllerZoneDeployResult`. */
export type BridgeZoneDeployResult = ZoneControllerZoneDeployResult;
/** @deprecated Use `ZoneControllerDeployResultSchema`. */
export const BridgeDeployResultSchema = ZoneControllerDeployResultSchema;
/** @deprecated Use `ZoneControllerDeployResult`. */
export type BridgeDeployResult = ZoneControllerDeployResult;
