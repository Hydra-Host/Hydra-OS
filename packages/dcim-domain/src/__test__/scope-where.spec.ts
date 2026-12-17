import { BadRequestException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import {
  compareAndSetWhere,
  InvalidInfraScopeError,
  operatorScope,
  resolveCreateOwner,
  resolveUpdateOwner,
  scopedAnd,
  scopeWhere,
  tenantScope,
  type InfraScope,
} from '../index';

interface Row {
  id: string;
  organizationId: string | null;
}

type Where = { AND?: Where[] } & Partial<Record<keyof Row, string | null>>;

const ROWS: Row[] = [
  { id: 'a-1', organizationId: 'org-a' },
  { id: 'b-1', organizationId: 'org-b' },
  { id: 'shared', organizationId: null },
];

function matches(row: Row, where: Where): boolean {
  const { AND, ...fields } = where;
  return (
    Object.entries(fields).every(([key, value]) => Reflect.get(row, key) === value) &&
    (AND ?? []).every((part) => matches(row, part))
  );
}

function ids(where: Where): string[] {
  return ROWS.filter((row) => matches(row, where)).map((row) => row.id);
}

const operator = () => operatorScope(() => undefined);

describe('scopeWhere', () => {
  it('pins a tenant to its organization under the named field', () => {
    expect(scopeWhere(tenantScope('org-a'), 'organizationId')).toEqual({ organizationId: 'org-a' });
    expect(scopeWhere(tenantScope('org-a'), 'ownerId')).toEqual({ ownerId: 'org-a' });
  });

  it('adds no condition for an operator', () => {
    expect(scopeWhere(operator(), 'organizationId')).toEqual({});
    expect(ids(scopeWhere(operator(), 'organizationId'))).toEqual(['a-1', 'b-1', 'shared']);
  });

  it('refuses a scope that is missing or not issued', () => {
    const literal: InfraScope = JSON.parse('{"kind":"operator"}');
    const missing: InfraScope = JSON.parse('null');

    expect(() => scopeWhere(literal, 'organizationId')).toThrow(InvalidInfraScopeError);
    expect(() => scopeWhere(missing, 'organizationId')).toThrow(InvalidInfraScopeError);
  });
});

describe('scopedAnd', () => {
  it('keeps the pin in AND so a filter on the same field cannot replace it', () => {
    const where = scopedAnd(tenantScope('org-a'), 'organizationId', { organizationId: 'org-b' });

    expect(where).toEqual({ AND: [{ organizationId: 'org-a' }, { organizationId: 'org-b' }] });
    expect(ids(where)).toEqual([]);
  });

  it('survives a top-level merge of the query filters', () => {
    const base = scopedAnd(tenantScope('org-a'), 'organizationId');
    const merged = { ...base, organizationId: 'org-b' };

    expect(ids(merged)).toEqual([]);
    expect(ids({ ...base, organizationId: 'org-a' })).toEqual(['a-1']);
  });

  it('narrows an operator query by its own filters only', () => {
    expect(ids(scopedAnd(operator(), 'organizationId', { organizationId: 'org-b' }))).toEqual(['b-1']);
  });
});

describe('resolveCreateOwner', () => {
  it('forces a tenant to its own organization', () => {
    expect(resolveCreateOwner(tenantScope('org-a'))).toBe('org-a');
    expect(resolveCreateOwner(tenantScope('org-a'), 'org-a')).toBe('org-a');
  });

  it('refuses a tenant that names another organization or a null owner', () => {
    expect(() => resolveCreateOwner(tenantScope('org-a'), 'org-b')).toThrow(BadRequestException);
    expect(() => resolveCreateOwner(tenantScope('org-a'), null)).toThrow(BadRequestException);
  });

  it('lets an operator name any organization or none', () => {
    expect(resolveCreateOwner(operator(), 'org-b')).toBe('org-b');
    expect(resolveCreateOwner(operator(), null)).toBeNull();
    expect(resolveCreateOwner(operator())).toBeNull();
  });
});

describe('resolveUpdateOwner', () => {
  it('never changes the owner for a tenant', () => {
    expect(resolveUpdateOwner(tenantScope('org-a'))).toBeUndefined();
    expect(resolveUpdateOwner(tenantScope('org-a'), 'org-a')).toBeUndefined();
    expect(() => resolveUpdateOwner(tenantScope('org-a'), 'org-b')).toThrow(BadRequestException);
    expect(() => resolveUpdateOwner(tenantScope('org-a'), null)).toThrow(BadRequestException);
  });

  it('lets an operator move the owner, clear it or leave it', () => {
    expect(resolveUpdateOwner(operator(), 'org-b')).toBe('org-b');
    expect(resolveUpdateOwner(operator(), null)).toBeNull();
    expect(resolveUpdateOwner(operator())).toBeUndefined();
  });
});

describe('compareAndSetWhere', () => {
  it('pins the owner that was read with the row', () => {
    expect(compareAndSetWhere(tenantScope('org-a'), 'organizationId', { id: 'a-1', owner: 'org-a' })).toEqual({
      id: 'a-1',
      organizationId: 'org-a',
    });
    expect(compareAndSetWhere(operator(), 'organizationId', { id: 'b-1', owner: 'org-b' })).toEqual({
      id: 'b-1',
      organizationId: 'org-b',
    });
  });

  it('pins a null owner for an unowned row an operator reads', () => {
    expect(compareAndSetWhere(operator(), 'organizationId', { id: 'shared', owner: null })).toEqual({
      id: 'shared',
      organizationId: null,
    });
  });

  it('refuses a row that the tenant scope does not cover', () => {
    expect(() => compareAndSetWhere(tenantScope('org-a'), 'organizationId', { id: 'b-1', owner: 'org-b' })).toThrow(
      InvalidInfraScopeError,
    );
    expect(() => compareAndSetWhere(tenantScope('org-a'), 'organizationId', { id: 'shared', owner: null })).toThrow(
      InvalidInfraScopeError,
    );
  });
});
