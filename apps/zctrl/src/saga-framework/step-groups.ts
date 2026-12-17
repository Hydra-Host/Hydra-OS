import type { SagaPlanManifest, StepGroupId } from '@repo/utils';

import type { LifecyclePlan } from './plan.types';
import type { SagaStepDef, SagaSteps } from './saga.types';

export function inGroup<const T extends SagaStepDef>(
  group: StepGroupId,
  steps: readonly T[],
): (T & { group: StepGroupId })[] {
  return steps.map((step) => ({ ...step, group }));
}

// the plan holds the run order; the saga def holds the groups
export function buildPlanManifest(plan: LifecyclePlan, saga: SagaSteps): SagaPlanManifest {
  const groups = new Map(saga.steps.map((step) => [step.name, step.group ?? null]));
  return {
    steps: plan.steps.map((step) => ({
      step_name: step.step_name,
      operation: step.operation || null,
      group: groups.get(step.step_name) ?? null,
    })),
  };
}
