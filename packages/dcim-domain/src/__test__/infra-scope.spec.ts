import { describe, expect, it, vi } from 'vitest';
import {
  InvalidInfraScopeError,
  isOperatorScope,
  operatorScope,
  scopeOrganizationId,
  tenantScope,
  type InfraScope,
} from '../index';

describe('tenantScope', () => {
  it('pins the organization and is frozen', () => {
    const scope = tenantScope('org-a');

    expect(scope).toEqual({ kind: 'tenant', organizationId: 'org-a' });
    expect(Object.isFrozen(scope)).toBe(true);
    expect(scopeOrganizationId(scope)).toBe('org-a');
  });

  it('refuses an empty organization id', () => {
    expect(() => tenantScope('')).toThrow(InvalidInfraScopeError);
  });
});

describe('operatorScope', () => {
  it('runs the gate before it issues the scope', () => {
    const gate = vi.fn();

    const scope = operatorScope(gate);

    expect(gate).toHaveBeenCalledOnce();
    expect(isOperatorScope(scope)).toBe(true);
    expect(scopeOrganizationId(scope)).toBeNull();
  });

  it('issues nothing when the gate throws', () => {
    expect(() =>
      operatorScope(() => {
        throw new Error('forbidden');
      }),
    ).toThrow('forbidden');
  });

  it('cannot be forged from a literal, a clone or the constructor of an issued scope', () => {
    const issued = operatorScope(() => undefined);
    const prototype: object | null = Object.getPrototypeOf(issued);
    const literal: InfraScope = JSON.parse('{"kind":"operator"}');

    expect(isOperatorScope(literal)).toBe(false);
    expect(isOperatorScope({ ...issued })).toBe(false);
    expect(isOperatorScope(Object.create(prototype))).toBe(false);
    expect(() => scopeOrganizationId(literal)).toThrow(InvalidInfraScopeError);
    expect(() => Reflect.construct(issued.constructor, [Symbol('operator-scope-issue')])).toThrow(
      InvalidInfraScopeError,
    );
  });
});

describe('scopeOrganizationId', () => {
  it('refuses a missing scope and an unknown kind', () => {
    const missing: InfraScope = JSON.parse('null');
    const unknown: InfraScope = JSON.parse('{"kind":"root"}');

    expect(() => scopeOrganizationId(missing)).toThrow('a scope is required');
    expect(() => scopeOrganizationId(unknown)).toThrow(InvalidInfraScopeError);
  });

  it('revalidates a tenant scope that skipped the constructor', () => {
    const empty: InfraScope = JSON.parse('{"kind":"tenant","organizationId":""}');

    expect(() => scopeOrganizationId(empty)).toThrow(InvalidInfraScopeError);
  });
});
