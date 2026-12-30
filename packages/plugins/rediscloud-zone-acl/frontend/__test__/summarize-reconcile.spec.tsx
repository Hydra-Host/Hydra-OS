import { describe, expect, it } from 'vitest';

import { summarizeReconcile } from '../status-card';

const result = {
  createdZoneIds: ['z1', 'z2'],
  adoptedZoneIds: ['z3'],
  deactivatedZoneIds: [],
  ruleUpdatedZoneIds: [],
  errors: [],
  drift: [],
};

describe('summarizeReconcile', () => {
  it('reports what an apply run did', () => {
    expect(summarizeReconcile({ ...result, mode: 'apply' })).toBe(
      'Created 2, adopted 1, torn down 0, rules updated 0, errors 0, drift 0.',
    );
  });

  it('says a plan run sent nothing and only counts what it would have made', () => {
    expect(summarizeReconcile({ ...result, mode: 'plan' })).toBe(
      'Plan mode, nothing sent to RedisCloud: would have made 2 created, 1 adopted, 0 torn down, 0 rules updated, 0 errors, 0 drift findings.',
    );
  });

  it('counts the drift findings in both modes', () => {
    const drift = [{ zoneId: 'z1', kind: 'active_without_user' as const }];

    expect(summarizeReconcile({ ...result, drift, mode: 'apply' })).toBe(
      'Created 2, adopted 1, torn down 0, rules updated 0, errors 0, drift 1.',
    );
    expect(summarizeReconcile({ ...result, drift, mode: 'plan' })).toContain('0 errors, 1 drift findings');
  });

  it('counts the rewritten rules in both modes', () => {
    const ruleUpdatedZoneIds = ['z4', 'z5'];

    expect(summarizeReconcile({ ...result, ruleUpdatedZoneIds, mode: 'apply' })).toBe(
      'Created 2, adopted 1, torn down 0, rules updated 2, errors 0, drift 0.',
    );
    expect(summarizeReconcile({ ...result, ruleUpdatedZoneIds, mode: 'plan' })).toContain(
      '0 torn down, 2 rules updated, 0 errors',
    );
  });
});
