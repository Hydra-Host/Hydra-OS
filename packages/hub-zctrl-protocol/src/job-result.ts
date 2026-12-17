import { z } from 'zod';

export const ZCTRL_TIMESTAMP_UNIT = 'Epoch seconds (not milliseconds) — the zone controller sends Date.now() / 1000';

/** @deprecated Use `ZCTRL_TIMESTAMP_UNIT`. */
export const BRIDGE_TIMESTAMP_UNIT = ZCTRL_TIMESTAMP_UNIT;

const jobResultEnvelopeFields = z.object({
  plan_id: z.string(),
  step_name: z.string(),
  operation: z
    .string()
    .nullable()
    .optional()
    .describe('Label the zone controller declared on the step; absent from ones that predate it'),
  status: z.string(),
  device_id: z.string(),
  zone_prefix: z.string(),
  event_type: z.enum(['stage_changed', 'job_failed', 'job_completed', 'job_blocked']),
  action_type: z.string(),
  result: z.record(z.unknown()).nullable().optional(),
  result_ref: z
    .string()
    .nullable()
    .optional()
    .describe(
      'Id of a result the zone controller offloaded to {zone}:results:work:data:{id} instead of sending it inline',
    ),
  error: z
    .object({
      message: z.string(),
      hardware_touched: z
        .boolean()
        .optional()
        .describe('False when no mutating step ran; absent means touched, as zone controllers that predate it send'),
    })
    .nullable()
    .optional(),
  attempt: z.number().default(0),
  deadline_at_ms: z
    .number()
    .int()
    .nullable()
    .optional()
    .describe('Epoch milliseconds by which a running wait step must finish; absent from ones that predate it'),
  budget_ms: z
    .number()
    .int()
    .nullable()
    .optional()
    .describe(
      'Milliseconds the zone controller budgeted for the step when it published deadline_at_ms; absent from ones that predate it',
    ),
  warning: z
    .object({
      code: z.string().describe('Machine-readable finding code, for example PXE-117'),
      message: z.string().describe('Operator-facing sentence the zone controller attached to the finding'),
    })
    .nullable()
    .optional()
    .describe('Non-fatal finding the zone controller attached to the step; absent from ones that predate it'),
  metadata: z.record(z.unknown()).nullable().optional(),
  timestamp: z.number().describe(ZCTRL_TIMESTAMP_UNIT),
});

// passthrough keeps a top-level field a newer zone controller sends; nested objects stay strict
export const jobResultEnvelopeSchema = jobResultEnvelopeFields.passthrough();

export type JobResultEnvelope = z.infer<typeof jobResultEnvelopeSchema>;

// the sender types against the fields, because passthrough's index signature accepts a misspelled key
export type JobResultEnvelopeInput = z.input<typeof jobResultEnvelopeFields>;
