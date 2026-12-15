// Proves: the email OTP routes give a required-SSO member no session and no new password, and still serve other members.
// Setup: the real better-auth handlers over an in-memory fake Prisma client; each code is read from the mail callback.
import { describe, expect, it } from 'vitest';
import { createAuthClient } from '../index';
import { MAIN_APP_PERMISSIONS } from '../rbac/main-app-permissions';
import {
  buildDatabase,
  credentialRow,
  memberRow,
  ORIGIN,
  providerRow,
  type Row,
  type Tables,
  userRow,
} from './sso-fake-database';

const SSO_REQUIRED_MESSAGE = 'Your organization requires SSO sign-in. Use Sign in with SSO.';
const MEMBER_EMAIL = 'member@acme.test';
const OWNER_EMAIL = 'owner@acme.test';
const OPTIONAL_SSO_MEMBER_EMAIL = 'member@optional.test';
const ORIGINAL_HASH = 'original-password-hash';
const MEMBER_GRANTS = [{ resource: 'device', action: 'read' }];
const OWNER_GRANTS = MAIN_APP_PERMISSIONS.map(({ resource, action }) => ({ resource, action }));

const USERS: Record<string, string> = {
  [MEMBER_EMAIL]: 'member-user',
  [OWNER_EMAIL]: 'owner-user',
  [OPTIONAL_SSO_MEMBER_EMAIL]: 'optional-user',
};

const setup = () => {
  const tables: Tables = {
    user: Object.entries(USERS).map(([email, id]) => userRow(id, email)),
    account: Object.values(USERS).map((id) => credentialRow(id, ORIGINAL_HASH)),
    session: [],
    verification: [],
    invitation: [],
    member: [
      memberRow('member-user', 'org-1', MEMBER_GRANTS),
      memberRow('owner-user', 'org-1', OWNER_GRANTS),
      memberRow('optional-user', 'org-2', MEMBER_GRANTS),
    ],
    ssoProvider: [
      providerRow({ domain: 'acme.test', organizationId: 'org-1', required: true }),
      providerRow({
        id: 'provider-2',
        providerId: 'org-optional',
        domain: 'optional.test',
        organizationId: 'org-2',
        required: false,
      }),
    ],
  };
  const sentCodes: string[] = [];
  const auth = createAuthClient({
    prismaClient: buildDatabase(tables),
    relaxRateLimit: true,
    relaxBreachCheck: true,
    sendVerificationOtp: async ({ otp }) => {
      sentCodes.push(otp);
    },
  });
  const post = (path: string, body: Row) =>
    auth.handler(
      new Request(`${ORIGIN}/api/v1/auth/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify(body),
      }),
    );
  const requestCode = async (path: string, body: Row) => {
    const requested = await post(path, body);
    const code = sentCodes.pop();
    if (!code) throw new Error(`no code was sent (${path} answered ${requested.status})`);
    return code;
  };
  return { tables, post, requestCode };
};

const signInWithCode = async (email: string) => {
  const { tables, post, requestCode } = setup();
  const otp = await requestCode('email-otp/send-verification-otp', { email, type: 'sign-in' });
  const response = await post('sign-in/email-otp', { email, otp });
  const body = await response.clone().json();
  return { status: response.status, message: body.message, sessions: tables['session']?.length };
};

const resetPasswordWithCode = async (email: string) => {
  const { tables, post, requestCode } = setup();
  const otp = await requestCode('email-otp/request-password-reset', { email });
  const response = await post('email-otp/reset-password', { email, otp, password: 'a-brand-new-password-42' });
  const body = await response.clone().json();
  const hash = tables['account']?.find((account) => account['userId'] === USERS[email])?.['password'];
  return { status: response.status, message: body.message, passwordRotated: hash !== ORIGINAL_HASH };
};

describe('required-SSO mode and email OTP sign-in', () => {
  it('refuses a non-owner member of a required-SSO organization and creates no session', async () => {
    expect(await signInWithCode(MEMBER_EMAIL)).toEqual({ status: 403, message: SSO_REQUIRED_MESSAGE, sessions: 0 });
  });

  it('signs in an owner-capable member of a required-SSO organization', async () => {
    expect(await signInWithCode(OWNER_EMAIL)).toMatchObject({ status: 200, sessions: 1 });
  });

  it('signs in a member of an organization with no required provider', async () => {
    expect(await signInWithCode(OPTIONAL_SSO_MEMBER_EMAIL)).toMatchObject({ status: 200, sessions: 1 });
  });
});

describe('required-SSO mode and email OTP password reset', () => {
  it('refuses a non-owner member of a required-SSO organization and leaves the password untouched', async () => {
    expect(await resetPasswordWithCode(MEMBER_EMAIL)).toEqual({
      status: 403,
      message: SSO_REQUIRED_MESSAGE,
      passwordRotated: false,
    });
  });

  it.each([
    ['an owner-capable member of a required-SSO organization', OWNER_EMAIL],
    ['a member of an organization with no required provider', OPTIONAL_SSO_MEMBER_EMAIL],
  ])('sets the new password for %s', async (_label, email) => {
    expect(await resetPasswordWithCode(email)).toMatchObject({ status: 200, passwordRotated: true });
  });
});
