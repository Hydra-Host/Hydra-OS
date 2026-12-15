// Proves: each route that the auth handler serves is held by the required-SSO rule or is exempt for a stated reason.
// Setup: the auth instance with each optional plugin on, over an in-memory fake Prisma client; a new route fails until listed.
import { describe, expect, it } from 'vitest';
import { runBeforeHook } from '../before-hooks';
import { createAuthClient } from '../index';
import { httpEndpointPaths } from '../replaced-built-in-routes';
import { buildDatabase, providerRow, type Row } from './sso-fake-database';

const SSO_REQUIRED_MESSAGE = 'Your organization requires SSO sign-in. Use Sign in with SSO.';
const MEMBER_EMAIL = 'member@acme.test';
const RESET_TOKEN = 'tok-1';

const GATED: Record<string, Row> = {
  '/sign-in/email': { email: MEMBER_EMAIL, password: 'correct horse battery staple' },
  '/sign-in/email-otp': { email: MEMBER_EMAIL, otp: '123456' },
  '/email-otp/reset-password': { email: MEMBER_EMAIL, otp: '123456', password: 'a-brand-new-password-42' },
  '/reset-password': { token: RESET_TOKEN, newPassword: 'a-brand-new-password-42' },
};

const NO_CREDENTIAL = 'creates no session and sets no password';
const SSO_SIGN_IN = 'is the SSO sign-in that the rule requires';
const NO_SOCIAL_PROVIDER = 'creates a session only for a social provider, and none is configured';
const NEW_USER_ONLY = 'creates a session only for a new user, who is a member of no organization';
const OWN_SESSION = 'needs a session and replaces it with a new one for the same user';
const SECOND_FACTOR = 'finishes a sign-in whose first factor is the gated /sign-in/email';

const EXEMPT: Record<string, string> = {
  '/account-info': NO_CREDENTIAL,
  '/callback/:id': NO_SOCIAL_PROVIDER,
  '/change-email': NO_CREDENTIAL,
  '/change-password': 'needs a session and the current password',
  '/delete-user': NO_CREDENTIAL,
  '/delete-user/callback': NO_CREDENTIAL,
  '/email-otp/change-email': NO_CREDENTIAL,
  '/email-otp/check-verification-otp': NO_CREDENTIAL,
  '/email-otp/request-email-change': NO_CREDENTIAL,
  '/email-otp/request-password-reset': NO_CREDENTIAL,
  '/email-otp/send-verification-otp': NO_CREDENTIAL,
  '/email-otp/verify-email': 'creates a session only with autoSignInAfterVerification, which is off',
  '/error': NO_CREDENTIAL,
  '/forget-password/email-otp': NO_CREDENTIAL,
  '/get-access-token': NO_CREDENTIAL,
  '/get-session': NO_CREDENTIAL,
  '/link-social': NO_CREDENTIAL,
  '/list-accounts': NO_CREDENTIAL,
  '/list-sessions': NO_CREDENTIAL,
  '/ok': NO_CREDENTIAL,
  '/refresh-token': NO_CREDENTIAL,
  '/request-password-reset': NO_CREDENTIAL,
  '/reset-password/:token': NO_CREDENTIAL,
  '/revoke-other-sessions': NO_CREDENTIAL,
  '/revoke-session': NO_CREDENTIAL,
  '/revoke-sessions': NO_CREDENTIAL,
  '/send-verification-email': NO_CREDENTIAL,
  '/sign-in/social': NO_SOCIAL_PROVIDER,
  '/sign-in/sso': SSO_SIGN_IN,
  '/sign-out': NO_CREDENTIAL,
  '/sign-up/complete': NEW_USER_ONLY,
  '/sign-up/email': NEW_USER_ONLY,
  '/sign-up/mode': NO_CREDENTIAL,
  '/sign-up/request-code': NO_CREDENTIAL,
  '/sso/callback': SSO_SIGN_IN,
  '/sso/callback/:providerId': SSO_SIGN_IN,
  '/sso/saml2/callback/:providerId': SSO_SIGN_IN,
  '/sso/saml2/logout/:providerId': NO_CREDENTIAL,
  '/sso/saml2/sp/acs/:providerId': SSO_SIGN_IN,
  '/sso/saml2/sp/metadata': NO_CREDENTIAL,
  '/sso/saml2/sp/slo/:providerId': NO_CREDENTIAL,
  '/two-factor/disable': OWN_SESSION,
  '/two-factor/enable': OWN_SESSION,
  '/two-factor/generate-backup-codes': NO_CREDENTIAL,
  '/two-factor/get-totp-uri': NO_CREDENTIAL,
  '/two-factor/send-otp': NO_CREDENTIAL,
  '/two-factor/verify-backup-code': SECOND_FACTOR,
  '/two-factor/verify-otp': SECOND_FACTOR,
  '/two-factor/verify-totp': SECOND_FACTOR,
  '/unlink-account': NO_CREDENTIAL,
  '/update-session': NO_CREDENTIAL,
  '/update-user': NO_CREDENTIAL,
  '/verify-email': 'creates a session only with autoSignInAfterVerification or a change-email token, and both are off',
  '/verify-password': NO_CREDENTIAL,
};

const database = () =>
  buildDatabase({
    user: [{ id: 'member-user', email: MEMBER_EMAIL }],
    member: [
      {
        userId: 'member-user',
        organizationId: 'org-1',
        deletedAt: null,
        assignedRole: { rolePermissions: [{ permission: { resource: 'device', action: 'read' } }] },
      },
    ],
    ssoProvider: [providerRow({ domain: 'acme.test', organizationId: 'org-1', required: true })],
  });

const setup = () =>
  createAuthClient({
    prismaClient: database(),
    isEmailDeliveryAvailable: () => true,
    sendSignUpCode: async () => {},
    onSignIn: async () => {},
  });

const beforeHook = (path: string, body: Row) =>
  runBeforeHook(
    { prismaClient: database(), verificationOptional: false },
    {
      path,
      body,
      context: {
        internalAdapter: {
          findVerificationValue: async (identifier) =>
            identifier === `reset-password:${RESET_TOKEN}` ? { value: 'member-user' } : null,
        },
      },
    },
  );

const servedPaths = (auth: ReturnType<typeof setup>): string[] => {
  const disabled = new Set(auth.options.disabledPaths);
  return [...new Set(httpEndpointPaths({ endpoints: auth.api }))].filter((path) => !disabled.has(path)).sort();
};

describe('required-SSO coverage of the served auth routes', () => {
  it('lists each served route as gated or exempt, and none as both', () => {
    const classified = [...Object.keys(GATED), ...Object.keys(EXEMPT)];

    expect(new Set(classified).size).toBe(classified.length);
    expect(classified.sort()).toEqual(servedPaths(setup()));
  });

  it('gives each exempt route a reason', () => {
    expect(Object.values(EXEMPT).filter((reason) => reason.trim() === '')).toEqual([]);
  });

  it.each(Object.entries(GATED))('refuses a required-SSO member on the gated route %s', async (path, body) => {
    await expect(beforeHook(path, body)).rejects.toMatchObject({
      status: 'FORBIDDEN',
      body: { message: SSO_REQUIRED_MESSAGE },
    });
  });

  it.each(Object.keys(EXEMPT))('does not hold the exempt route %s to the required-SSO rule', async (path) => {
    const outcome = await beforeHook(path, { ...GATED['/sign-in/email'], ...GATED['/reset-password'] }).then(
      () => null,
      (error: unknown) => error,
    );

    expect(outcome).not.toMatchObject({ status: 'FORBIDDEN', body: { message: SSO_REQUIRED_MESSAGE } });
  });

  it('keeps off the options that would let an exempt route create a session', () => {
    const { options } = setup();

    expect(options).not.toHaveProperty('socialProviders');
    expect(options).not.toHaveProperty('emailVerification.autoSignInAfterVerification');
    expect(options).not.toHaveProperty('user.changeEmail');
  });
});
