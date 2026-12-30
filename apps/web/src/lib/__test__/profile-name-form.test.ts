// Proves: the profile form applies the person-name rule to changed names only, and resends only changed names.
import { describe, expect, it } from 'vitest';

import { buildProfileFormSchema, changedProfileFields } from '../profile-name-form';

const stored = { firstName: 'Ada', lastName: 'Lovelace' };

describe('buildProfileFormSchema', () => {
  it('rejects a refused character in a changed name', () => {
    const result = buildProfileFormSchema(stored).safeParse({ firstName: 'Ada\u202E', lastName: 'Lovelace' });
    expect(result.error?.issues.map((issue) => issue.message)).toEqual([
      'First name contains characters that are not allowed: U+202E',
    ]);
  });

  it('lets a stored name that holds a refused character stay as it is', () => {
    const schema = buildProfileFormSchema({ firstName: 'Ada\u202E', lastName: 'Lovelace' });
    expect(schema.safeParse({ firstName: 'Ada\u202E', lastName: "Love-lace's" }).success).toBe(true);
  });
});

describe('buildProfileFormSchema with an empty name column', () => {
  const empty = { firstName: '', lastName: '' };

  it('rejects a fallback name that holds a refused character, so the form shows it before submit', () => {
    const result = buildProfileFormSchema(empty).safeParse({ firstName: 'Ada\u202E', lastName: 'Lovelace' });
    expect(result.error?.issues.map((issue) => issue.message)).toEqual([
      'First name contains characters that are not allowed: U+202E',
    ]);
  });

  it('accepts a fallback name without a refused character', () => {
    expect(buildProfileFormSchema(empty).safeParse({ firstName: 'Ada', lastName: 'Lovelace' }).success).toBe(true);
  });
});

describe('changedProfileFields', () => {
  it('sends only the names that changed', () => {
    expect(changedProfileFields({ firstName: 'Ada', lastName: 'Byron' }, stored)).toEqual({ lastName: 'Byron' });
    expect(changedProfileFields({ firstName: 'Augusta', lastName: 'Lovelace' }, stored)).toEqual({
      firstName: 'Augusta',
    });
  });

  it('sends nothing when no name changed', () => {
    expect(changedProfileFields({ firstName: 'Ada', lastName: 'Lovelace' }, stored)).toEqual({});
    expect(changedProfileFields({ firstName: 'Ada', lastName: 'Lovelace' }, { firstName: ' Ada ', lastName: 'Lovelace' })).toEqual({});
  });

  it('sends both names when the name columns are empty, so the columns are filled', () => {
    const empty = { firstName: '', lastName: '' };
    expect(changedProfileFields({ firstName: 'Ada', lastName: 'Byron' }, empty)).toEqual({
      firstName: 'Ada',
      lastName: 'Byron',
    });
    expect(changedProfileFields({ firstName: 'Ada', lastName: 'Lovelace' }, empty)).toEqual({
      firstName: 'Ada',
      lastName: 'Lovelace',
    });
  });

  it('sends only the name whose column is empty when the other column is unchanged', () => {
    expect(
      changedProfileFields({ firstName: 'Ada', lastName: 'Lovelace' }, { firstName: 'Ada', lastName: '' }),
    ).toEqual({ lastName: 'Lovelace' });
  });
});
