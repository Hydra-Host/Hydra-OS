import { describe, expect, it } from 'vitest';
import { memberRoleChangedFields, previousRoleField } from '../role-evidence';

const member = { userId: 'u-1', user: { email: 'member@example.com' } };

describe('memberRoleChangedFields', () => {
  it('names only the new role when no previous role is given', () => {
    expect(memberRoleChangedFields(member, 'r-new')).toEqual({
      targetLabel: 'member@example.com',
      metadata: { userId: 'u-1', assignedRoleId: 'r-new' },
    });
  });

  it('adds the previous role when one is given', () => {
    expect(memberRoleChangedFields(member, 'r-new', 'r-old').metadata).toEqual({
      userId: 'u-1',
      assignedRoleId: 'r-new',
      previousRoleId: 'r-old',
    });
  });

  it('leaves the previous role out when it is null', () => {
    expect(memberRoleChangedFields(member, 'r-new', null).metadata).not.toHaveProperty('previousRoleId');
  });
});

describe('previousRoleField', () => {
  it('names the previous role under the default key', () => {
    expect(previousRoleField('r-old')).toEqual({ previousRoleId: 'r-old' });
  });

  it('uses the given key', () => {
    expect(previousRoleField('r-old', 'sourcePreviousRoleId')).toEqual({ sourcePreviousRoleId: 'r-old' });
  });

  it('is empty when there is no previous role', () => {
    expect(previousRoleField(undefined)).toEqual({});
    expect(previousRoleField(null)).toEqual({});
  });
});
