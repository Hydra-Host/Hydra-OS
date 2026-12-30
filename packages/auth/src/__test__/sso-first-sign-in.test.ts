import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAuthClient } from '../index';
import { buildDatabase, ORIGIN, signInViaSso, type Row, type Tables } from './sso-fake-database';

// Authentik's default profile mapping: given_name falls back to the full name and family_name is omitted.
const authentikClaims = {
  sub: 'idp-subject-1',
  email: 'ada@acme.test',
  email_verified: true,
  name: 'Ada Allowed',
  given_name: 'Ada Allowed',
};

describe('first sso sign-in of a new user', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('creates the user and a session from an Authentik profile', async () => {
    const { callback, tables } = await signInViaSso(authentikClaims);

    expect(callback.status).toBe(302);
    expect(callback.headers.get('location')).toBe(`${ORIGIN}/`);
    expect(callback.headers.getSetCookie().join(';')).toContain('session_token');
    expect(tables['user']).toEqual([
      expect.objectContaining({ email: 'ada@acme.test', firstName: 'Ada', lastName: 'Allowed', emailVerified: true }),
    ]);
  });

  it('derives both names from the name claim when the IdP sends no given_name', async () => {
    const { given_name: _given, ...claims } = authentikClaims;
    const { callback, tables } = await signInViaSso(claims);

    expect(callback.headers.get('location')).toBe(`${ORIGIN}/`);
    expect(tables['user']).toEqual([expect.objectContaining({ firstName: 'Ada', lastName: 'Allowed' })]);
  });

  it('reuses a single-token name for both parts', async () => {
    const { tables } = await signInViaSso({ ...authentikClaims, name: 'Madonna', given_name: 'Madonna' });

    expect(tables['user']).toEqual([expect.objectContaining({ firstName: 'Madonna', lastName: 'Madonna' })]);
  });

  it('fails with a clear message when the IdP supplies no name at all', async () => {
    const { given_name: _given, name: _name, ...claims } = authentikClaims;
    const { callback, tables } = await signInViaSso(claims);

    expect(callback.headers.get('location')).toContain('error=USER_NAME_REQUIRED&error_description=A+name+is+required+to+create+a+user.');
    expect(tables['user']).toHaveLength(0);
  });
});

describe('password sign-up still requires both names', () => {
  const signUp = async (names: Row) => {
    const tables: Tables = { user: [], account: [], session: [], verification: [], member: [], ssoProvider: [] };
    const auth = createAuthClient({
      prismaClient: buildDatabase(tables),
      relaxBreachCheck: true,
      relaxEmailVerification: true,
      relaxRateLimit: true,
    });
    const response = await auth.handler(
      new Request(`${ORIGIN}/api/v1/auth/sign-up/email`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify({
          email: 'ada@acme.test',
          password: 'a-long-enough-password-1',
          name: 'Ada Lovelace',
          ...names,
        }),
      }),
    );
    return { response, tables };
  };

  it('rejects a body without firstName', async () => {
    const { response, tables } = await signUp({ lastName: 'Lovelace' });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ message: 'firstName is required' });
    expect(tables['user']).toHaveLength(0);
  });

  it('rejects a body without lastName', async () => {
    const { response } = await signUp({ firstName: 'Ada' });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ message: 'lastName is required' });
  });

  it('keeps the names the caller sent', async () => {
    const { response, tables } = await signUp({ firstName: 'Augusta Ada', lastName: 'King' });

    expect(response.status).toBe(200);
    expect(tables['user']).toEqual([expect.objectContaining({ firstName: 'Augusta Ada', lastName: 'King' })]);
  });
});
