// Proves: only email verification at sign-up is served by the email OTP plugin, and no other code is ever stored.
// Setup: the real better-auth handler over an in-memory fake Prisma client; each code is read from the mail callback.
import { describe, expect, it } from 'vitest';

import { createAuthClient } from '../index';
import { emailOtpDisabledPaths, httpEndpointPaths, KEPT_EMAIL_OTP_PATHS } from '../replaced-built-in-routes';
import { buildDatabase, ORIGIN, type Row, type Tables, userRow } from './sso-fake-database';

const KNOWN_EMAIL = 'known@example.com';
const UNKNOWN_EMAIL = 'unknown@example.com';

const emailOtpPlugin = (auth: ReturnType<typeof createAuthClient>) => {
  const plugin = auth.options.plugins.find((candidate) => candidate.id === 'email-otp');
  if (!plugin || !('endpoints' in plugin)) throw new Error('the auth client has no email OTP plugin');
  return plugin;
};

const registeredPaths = (auth: ReturnType<typeof createAuthClient>): string[] => httpEndpointPaths(emailOtpPlugin(auth));
const disabledPaths = (auth: ReturnType<typeof createAuthClient>): string[] => emailOtpDisabledPaths(emailOtpPlugin(auth));

const setup = () => {
  const tables: Tables = {
    user: [{ ...userRow('known-user', KNOWN_EMAIL), emailVerified: false }],
    account: [],
    session: [],
    verification: [],
    member: [],
    ssoProvider: [],
    invitation: [],
  };
  const sentCodes: { otp: string; type: string }[] = [];
  const auth = createAuthClient({
    prismaClient: buildDatabase(tables, { user: { image: null, twoFactorEnabled: false } }),
    relaxRateLimit: true,
    relaxBreachCheck: true,
    sendVerificationOtp: async ({ otp, type }) => {
      sentCodes.push({ otp, type });
    },
  });
  const call = async (method: string, path: string, body?: Row) => {
    const response = await auth.handler(
      new Request(`${ORIGIN}/api/v1/auth${path}`, {
        method,
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    return { status: response.status, text: await response.text() };
  };
  return { tables, sentCodes, auth, call };
};

describe('the email OTP routes that the hub does not use', () => {
  it.each(disabledPaths(setup().auth))(
    'answers POST %s with 404',
    async (path) => {
      const { call, tables } = setup();

      const response = await call('POST', path, {
        email: KNOWN_EMAIL,
        otp: '123456',
        password: 'a-brand-new-password-42',
      });

      expect(response.status).toBe(404);
      expect(tables['session']).toEqual([]);
      expect(tables['verification']).toEqual([]);
    },
  );

  it.each(['sign-in', 'forget-password', 'change-email', 'unknown-type'])(
    'refuses to send a %s code, stores nothing and answers a known and an unknown email alike',
    async (type) => {
      const { call, tables, sentCodes } = setup();

      const known = await call('POST', '/email-otp/send-verification-otp', { email: KNOWN_EMAIL, type });
      const unknown = await call('POST', '/email-otp/send-verification-otp', { email: UNKNOWN_EMAIL, type });

      expect(known.status).toBe(400);
      expect(unknown).toEqual(known);
      expect(tables['verification']).toEqual([]);
      expect(sentCodes).toEqual([]);
    },
  );

  it('refuses a send request with no type', async () => {
    const { call, tables } = setup();

    const response = await call('POST', '/email-otp/send-verification-otp', { email: KNOWN_EMAIL });

    expect(response.status).toBe(400);
    expect(tables['verification']).toEqual([]);
  });
});

describe('email verification by code', () => {
  it('sends a code for the email-verification type and verifies the address with it', async () => {
    const { call, tables, sentCodes } = setup();

    const send = await call('POST', '/email-otp/send-verification-otp', {
      email: KNOWN_EMAIL,
      type: 'email-verification',
    });
    const sent = sentCodes.pop();
    if (!sent) throw new Error('no code was sent');
    const verify = await call('POST', '/email-otp/verify-email', { email: KNOWN_EMAIL, otp: sent.otp });

    expect(send.status).toBe(200);
    expect(sent.type).toBe('email-verification');
    expect(verify.status).toBe(200);
    expect(tables['user']?.[0]?.['emailVerified']).toBe(true);
    expect(tables['session']).toEqual([]);
  });
});

describe('the routes that the email OTP plugin registers', () => {
  it('registers the two kept routes', () => {
    expect(registeredPaths(setup().auth)).toEqual(expect.arrayContaining([...KEPT_EMAIL_OTP_PATHS]));
  });

  it('disables every other route, the passwordless sign-in included', () => {
    const disabled = disabledPaths(setup().auth);

    expect(disabled).toContain('/sign-in/email-otp');
    expect(disabled).not.toContain(KEPT_EMAIL_OTP_PATHS[0]);
    expect(disabled).not.toContain(KEPT_EMAIL_OTP_PATHS[1]);
  });
});
