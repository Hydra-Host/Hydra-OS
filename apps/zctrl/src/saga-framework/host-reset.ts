import { z } from 'zod';

import type { HostResetRecord } from './saga.types';

export const HOST_RESET_METADATA_KEY = 'host_reset';

export const planHostResetSchema = z.object({
  reset_at_ms: z.number().nonnegative(),
  bmc_stack: z.string().min(1),
  step_name: z.string().min(1),
});

export type PlanHostReset = z.infer<typeof planHostResetSchema>;

export function readPlanHostReset(metadata: Record<string, unknown>): PlanHostReset | null {
  const parsed = planHostResetSchema.safeParse(metadata[HOST_RESET_METADATA_KEY]);
  return parsed.success ? parsed.data : null;
}

// a saga can reset the host more than once, and only the newest reset fences agent sessions
export function mergePlanHostReset(
  metadata: Record<string, unknown>,
  stepName: string,
  record: HostResetRecord,
): Record<string, unknown> | null {
  const prior = readPlanHostReset(metadata);
  if (prior !== null && prior.reset_at_ms >= record.resetAtMs) return null;
  // a fact the reader would drop must fail the step that records it, not vanish
  const fact = planHostResetSchema.parse({
    reset_at_ms: record.resetAtMs,
    bmc_stack: record.bmcStack,
    step_name: stepName,
  });
  return { ...metadata, [HOST_RESET_METADATA_KEY]: fact };
}
