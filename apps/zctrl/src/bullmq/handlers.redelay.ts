import { z } from 'zod';

import { HANDOFF_DEFER_REDIS_KEY_PREFIX } from './bullmq.types';
import type { ProcessableJob } from './handlers.types';
import { sealZctrlLocalJob } from './zctrl-local-sig';

const handoffDeferStateSchema = z.object({
  first_deferred_at: z.number().finite().nonnegative(),
  attempts: z.number().int().nonnegative(),
});

export type HandoffDeferState = z.infer<typeof handoffDeferStateSchema>;

export function handoffDeferJobKey(job: ProcessableJob<Record<string, unknown>>, planId: string): string {
  return job.id ?? planId;
}

export function handoffDeferRedisKey(jobKey: string): string {
  return `${HANDOFF_DEFER_REDIS_KEY_PREFIX}:${jobKey}`;
}

export function parseHandoffDeferState(raw: string | null): HandoffDeferState | null {
  if (raw === null) return null;
  try {
    const result = handoffDeferStateSchema.safeParse(JSON.parse(raw));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

export function resealZctrlLocalJob(
  job: ProcessableJob<Record<string, unknown>>,
  root: Buffer,
): Record<string, unknown> {
  const envelope = sealZctrlLocalJob(root, job.data, {
    job_id: job.id ?? '',
    job_name: job.name,
    queue_name: job.queue.name,
  });
  return { data: JSON.stringify(envelope) };
}
