import { getStep } from './steps';
import type { Plan, PlanStep } from './types';

function validatePlanStep(raw: unknown, i: number): PlanStep {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`plan.steps[${i}] must be an object`);
  }
  const r: Record<string, unknown> = { ...raw };
  if (typeof r.step !== 'string' || !r.step) throw new Error(`plan.steps[${i}].step must be a non-empty string`);
  getStep(r.step); // throws (with the known-ids list) if the step doesn't exist
  if (r.always !== undefined && typeof r.always !== 'boolean') {
    throw new Error(`plan.steps[${i}].always must be a boolean`);
  }
  if (r.assert !== undefined && typeof r.assert !== 'boolean') {
    throw new Error(`plan.steps[${i}].assert must be a boolean`);
  }
  return { step: r.step, params: r.params, always: r.always === true, assert: r.assert === true };
}

/** Validate an arbitrary parsed object into a Plan (used for inline/assembled plans). */
export function validatePlan(raw: unknown): Plan {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('plan must be an object');
  const r: Record<string, unknown> = { ...raw };
  if (typeof r.name !== 'string' || !r.name) throw new Error('plan.name must be a non-empty string');
  if (!Array.isArray(r.steps) || r.steps.length === 0) throw new Error('plan.steps must be a non-empty array');
  if (r.select !== undefined && r.select !== 'inventory' && r.select !== 'any') {
    throw new Error("plan.select must be 'inventory' or 'any'");
  }
  return {
    name: r.name,
    description: typeof r.description === 'string' ? r.description : undefined,
    select: r.select === 'any' ? 'any' : 'inventory',
    steps: r.steps.map(validatePlanStep),
  };
}
