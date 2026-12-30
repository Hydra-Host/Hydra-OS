import { Injectable } from '@nestjs/common';

import { IDENTITY_UNRESOLVED_LOG, type RedfishSessionWarning, STACK_DIVERGENCE_LOG } from '../../redfish/index.js';
import type { SagaContext, StepWarning } from '../../saga-framework/saga.types';

export interface IdentityWarningSource {
  take(jobId: string): readonly RedfishSessionWarning[];
}

export const NO_IDENTITY_WARNINGS: IdentityWarningSource = { take: () => [] };

@Injectable()
export class IdentityWarningLedger implements IdentityWarningSource {
  private readonly byJob = new Map<string, RedfishSessionWarning[]>();

  record(warning: RedfishSessionWarning): void {
    this.byJob.set(warning.jobId, [...(this.byJob.get(warning.jobId) ?? []), warning]);
  }

  take(jobId: string): readonly RedfishSessionWarning[] {
    const warnings = this.byJob.get(jobId) ?? [];
    this.byJob.delete(jobId);
    return warnings;
  }
}

// an unresolved identity causes its divergence, so its code names the step's one warning
export function identityStepWarning(warnings: readonly RedfishSessionWarning[]): StepWarning | null {
  const first = warnings.find((warning) => warning.identityWarning !== null) ?? warnings[0];
  if (first === undefined) return null;
  const subject = `resolved ${first.resolvedStack}, routed ${first.routingStack}, tag ${first.tag}`;
  return first.identityWarning === null
    ? { code: 'stackDivergence', message: `${STACK_DIVERGENCE_LOG}: ${subject}` }
    : { code: first.identityWarning.code, message: `${IDENTITY_UNRESOLVED_LOG}: ${subject}` };
}

// the runner keeps one warning per step, so a warning the step attaches itself wins
export async function withIdentityWarnings<T>(
  source: IdentityWarningSource,
  ctx: SagaContext,
  run: (ctx: SagaContext) => Promise<T>,
): Promise<T> {
  const attached: { warning?: StepWarning } = {};
  const stepCtx: SagaContext = {
    ...ctx,
    attachWarning: (warning) => {
      attached.warning = warning;
      ctx.attachWarning?.(warning);
    },
  };
  try {
    return await run(stepCtx);
  } finally {
    const warning = identityStepWarning(source.take(ctx.jobId));
    if (warning !== null && attached.warning === undefined) ctx.attachWarning?.(warning);
  }
}
