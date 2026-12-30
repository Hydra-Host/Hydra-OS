import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROVIDER_ID, providerRow, signInViaSso, type Row } from './sso-fake-database';

const claims = {
  sub: 'idp-subject-1',
  email: 'ada@acme.test',
  email_verified: true,
  name: 'Ada Allowed',
  given_name: 'Ada Allowed',
};

const failingProvisionUser = async () => {
  throw new Error('provisioning failed');
};

const strictProvider = { ssoProvider: [providerRow({ strict: true })] };

const expectRefusedSignIn = async (callback: Response) => {
  expect(callback.status).toBe(403);
  expect(await callback.json()).toMatchObject({ code: 'SSO_PROVISIONING_FAILED' });
  expect(callback.headers.getSetCookie().join(';')).not.toContain('session_token');
};

describe('provisioning failure at sso sign-in', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('gives 403, no session cookie and no session row for a strict provider', async () => {
    const { callback, tables } = await signInViaSso(claims, {
      seed: strictProvider,
      ssoProvisionUser: failingProvisionUser,
    });

    await expectRefusedSignIn(callback);
    expect(tables['session']).toHaveLength(0);
    expect(tables['user']).toHaveLength(1);
  });

  it('keeps the session for a provider that is not strict', async () => {
    const { callback, tables } = await signInViaSso(claims, {
      seed: { ssoProvider: [providerRow({ strict: false })] },
      ssoProvisionUser: failingProvisionUser,
    });

    expect(callback.status).toBe(302);
    expect(callback.headers.getSetCookie().join(';')).toContain('session_token');
    expect(tables['session']).toHaveLength(1);
  });

  it('keeps a session of the same user that exists before the attempt', async () => {
    const earlierSession: Row = {
      id: 'session-earlier',
      userId: 'user-ada',
      token: 'earlier-session-token',
      expiresAt: new Date(Date.now() + 60_000),
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const { callback, tables } = await signInViaSso(claims, {
      seed: {
        ...strictProvider,
        user: [
          {
            id: 'user-ada',
            email: 'ada@acme.test',
            emailVerified: true,
            name: 'Ada Allowed',
            firstName: 'Ada',
            lastName: 'Allowed',
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ],
        account: [{ id: 'account-ada', userId: 'user-ada', providerId: PROVIDER_ID, accountId: 'idp-subject-1' }],
        session: [earlierSession],
      },
      ssoProvisionUser: failingProvisionUser,
    });

    await expectRefusedSignIn(callback);
    expect(tables['session']).toEqual([earlierSession]);
  });

  it('keeps the session of a strict provider when provisioning succeeds', async () => {
    const provisionUser = vi.fn(async () => {});
    const { callback, tables } = await signInViaSso(claims, { seed: strictProvider, ssoProvisionUser: provisionUser });

    expect(callback.status).toBe(302);
    expect(provisionUser).toHaveBeenCalledTimes(1);
    expect(tables['session']).toHaveLength(1);
  });
});
