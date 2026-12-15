import { describe, expect, it } from 'vitest';

import { PlanJsonSchema, PlanStepJsonSchema } from '../test';

describe('PlanStepJsonSchema assert', () => {
  it('refuses assert without always', () => {
    for (const step of [
      { step: 'end-rental', assert: true },
      { step: 'end-rental', always: false, assert: true },
    ]) {
      const result = PlanStepJsonSchema.safeParse(step);
      expect(result.success).toBe(false);
      expect(result.error?.issues).toEqual([
        expect.objectContaining({ path: ['assert'], message: 'assert needs always: true' }),
      ]);
    }
  });

  it('accepts an always+assert step and an always step without assert', () => {
    expect(PlanStepJsonSchema.parse({ step: 'verify-ufm-released', always: true, assert: true })).toEqual({
      step: 'verify-ufm-released',
      always: true,
      assert: true,
    });
    expect(PlanStepJsonSchema.safeParse({ step: 'end-rental', always: true }).success).toBe(true);
  });

  it('refuses a plan carrying such a step, at its index', () => {
    const result = PlanJsonSchema.safeParse({ name: 'x', steps: [{ step: 'a' }, { step: 'b', assert: true }] });
    expect(result.error?.issues.map((i) => i.path)).toEqual([['steps', 1, 'assert']]);
  });
});
