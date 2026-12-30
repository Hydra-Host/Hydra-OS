import { describe, expect, it } from 'vitest';
import { PERSON_NAME_RULES } from '../person-name';
import { UpdateUserRequestSchema, UserProfileSchema } from '../users';

describe('UserProfileSchema', () => {
  const INTERNAL_FIELDS = [
    'role',
    'banned',
    'banReason',
    'banExpires',
    'phoneNumber',
    'phoneNumberVerified',
    'emailVerified',
  ];

  it('strips internal account fields from a full user row', () => {
    const fullRow = {
      id: 'u1',
      email: 'a@b.com',
      firstName: 'A',
      lastName: 'B',
      name: 'A B',
      image: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      role: 'admin',
      banned: true,
      banReason: 'spam',
      banExpires: new Date(),
      phoneNumber: '+15555550100',
      phoneNumberVerified: true,
      emailVerified: true,
    };

    const parsed = UserProfileSchema.parse(fullRow);

    for (const field of INTERNAL_FIELDS) {
      expect(parsed).not.toHaveProperty(field);
    }
    expect(parsed).toMatchObject({ id: 'u1', email: 'a@b.com', firstName: 'A', lastName: 'B' });
  });

  it('accepts a minimal profile and rejects an invalid email', () => {
    const base = {
      id: 'u1',
      firstName: null,
      lastName: null,
      name: null,
      image: null,
      createdAt: new Date(),
      updatedAt: null,
    };
    expect(UserProfileSchema.safeParse({ ...base, email: 'a@b.com' }).success).toBe(true);
    expect(UserProfileSchema.safeParse({ ...base, email: 'not-an-email' }).success).toBe(false);
  });
});

describe('UpdateUserRequestSchema', () => {
  it('trims the names it accepts', () => {
    expect(UpdateUserRequestSchema.parse({ firstName: '  Ada ', lastName: ' Lovelace' })).toEqual({
      firstName: 'Ada',
      lastName: 'Lovelace',
    });
  });

  it.each(['', '   '])('rejects a first or last name of %j', (blank) => {
    expect(UpdateUserRequestSchema.safeParse({ firstName: blank }).error?.issues[0]?.message).toBe(
      'First name is required',
    );
    expect(UpdateUserRequestSchema.safeParse({ lastName: blank }).error?.issues[0]?.message).toBe(
      'Last name is required',
    );
  });

  it('leaves out a name that is not sent', () => {
    expect(UpdateUserRequestSchema.parse({ lastName: 'Lovelace' })).toEqual({ lastName: 'Lovelace' });
  });

  it.each([
    ['a line break', 'Ada\nLovelace', 'U+000A'],
    ['a direction control', 'Ada\u202ELovelace', 'U+202E'],
    ['an angle bracket', 'Ada<b>', '< >'],
  ])('rejects %s in a first or last name', (_label, name, shown) => {
    expect(UpdateUserRequestSchema.safeParse({ firstName: name }).error?.issues[0]?.message).toBe(
      `First name contains characters that are not allowed: ${shown}`,
    );
    expect(UpdateUserRequestSchema.safeParse({ lastName: name }).error?.issues[0]?.message).toBe(
      `Last name contains characters that are not allowed: ${shown}`,
    );
  });

  it("accepts an apostrophe, a hyphen and a non-Latin name", () => {
    expect(UpdateUserRequestSchema.parse({ firstName: "D'Arcy", lastName: 'Smith-Jones' })).toEqual({
      firstName: "D'Arcy",
      lastName: 'Smith-Jones',
    });
    expect(UpdateUserRequestSchema.parse({ firstName: '太郎', lastName: 'محمد' })).toEqual({
      firstName: '太郎',
      lastName: 'محمد',
    });
  });

  it('states the character rule in the published description of each name field', () => {
    expect(UpdateUserRequestSchema.shape.firstName.description).toContain(PERSON_NAME_RULES);
    expect(UpdateUserRequestSchema.shape.lastName.description).toContain(PERSON_NAME_RULES);
  });
});
