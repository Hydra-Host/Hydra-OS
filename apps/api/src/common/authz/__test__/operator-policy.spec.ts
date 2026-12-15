import { ForbiddenException } from '@nestjs/common';
import { ContextService } from 'src/common/context/context.service';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DesignationOperatorPolicy, type OperatorCandidateOrg, type OperatorPolicy } from '../operator-policy';

const malformedOrg: OperatorCandidateOrg = JSON.parse('{}');

describe('DesignationOperatorPolicy (BOSS default-deny)', () => {
  const policy = new DesignationOperatorPolicy();

  it('grants operator only to the explicitly designated org', () => {
    expect(policy.isInstanceOperator({ isInstanceOperator: true })).toBe(true);
  });

  it('denies a non-designated org', () => {
    expect(policy.isInstanceOperator({ isInstanceOperator: false })).toBe(false);
  });

  it('fails closed on a missing/undefined designation', () => {
    expect(policy.isInstanceOperator(malformedOrg)).toBe(false);
  });
});

describe('ContextService.requireInstanceOperator', () => {
  afterEach(() => vi.restoreAllMocks());

  function serviceWithPolicy(policy: OperatorPolicy): ContextService {
    const svc = new ContextService(policy);
    vi.spyOn(ContextService.prototype, 'organization', 'get').mockReturnValue(JSON.parse('{}'));
    return svc;
  }

  it('is a no-op when the policy allows', () => {
    const svc = serviceWithPolicy({ isInstanceOperator: () => true });
    expect(() => svc.requireInstanceOperator()).not.toThrow();
  });

  it('throws ForbiddenException when the policy denies', () => {
    const svc = serviceWithPolicy({ isInstanceOperator: () => false });
    expect(() => svc.requireInstanceOperator()).toThrow(ForbiddenException);
  });
});

describe('ContextService.requireOperatorAudience', () => {
  afterEach(() => vi.restoreAllMocks());

  function serviceInAudience(inAudience: boolean): ContextService {
    const svc = new ContextService({ isInstanceOperator: () => false });
    vi.spyOn(ContextService.prototype, 'isOperatorAudience', 'get').mockReturnValue(inAudience);
    return svc;
  }

  it('is a no-op for a caller in the operator audience', () => {
    expect(() => serviceInAudience(true).requireOperatorAudience()).not.toThrow();
  });

  it('throws ForbiddenException that names the audience for a caller outside it', () => {
    const call = () => serviceInAudience(false).requireOperatorAudience();
    expect(call).toThrow(ForbiddenException);
    expect(call).toThrow('This action is restricted to the instance operator and staff');
  });
});
