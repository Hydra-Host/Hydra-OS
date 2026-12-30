// Proves: with Redis as secondary storage, an unverified account can get, resend and use its email verification code.
// Setup: the real better-auth handler over an in-memory fake Prisma client and an in-memory secondary storage.
import { describe, expect, it } from 'vitest';

import { createAuthClient } from '../index';
import { buildDatabase, memoryStorage, ORIGIN, type Row, type Tables, userRow } from './sso-fake-database';

const EMAIL = 'unverified@example.com';

const setup = () => {
  const user: Row = { ...userRow('unverified-user', EMAIL), emailVerified: false };
  const tables: Tables = {
    user: [user],
    account: [],
    session: [],
    verification: [],
    member: [],
    ssoProvider: [],
    invitation: [],
  };
  const store = new Map<string, string>();
  const codes: string[] = [];
  const auth = createAuthClient({
    prismaClient: buildDatabase(tables, { user: { image: null, twoFactorEnabled: false } }),
    secondaryStorage: memoryStorage(store),
    relaxRateLimit: true,
    relaxBreachCheck: true,
    sendVerificationOtp: async ({ otp }) => {
      codes.push(otp);
    },
  });
  const post = (path: string, body: Row) =>
    auth.handler(
      new Request(`${ORIGIN}/api/v1/auth${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify(body),
      }),
    );
  const sendCode = () => post('/email-otp/send-verification-otp', { email: EMAIL, type: 'email-verification' });
  const verify = (otp: string | undefined) => post('/email-otp/verify-email', { email: EMAIL, otp });
  return { user, tables, store, codes, post, sendCode, verify };
};

describe('email verification codes with secondary storage', () => {
  it('sends a code that verifies the address once', async () => {
    const { user, tables, store, codes, sendCode, verify } = setup();

    expect((await sendCode()).status).toBe(200);
    expect(codes).toHaveLength(1);
    expect((await verify(codes[0])).status).toBe(200);
    expect(user['emailVerified']).toBe(true);
    expect(tables['verification']).toEqual([]);
    expect([...store.keys()].filter((key) => key.startsWith('verification:'))).toEqual([]);
    expect((await verify(codes[0])).status).toBe(400);
  });

  it('sends a code from the verification email route', async () => {
    const { codes, post } = setup();

    expect((await post('/send-verification-email', { email: EMAIL })).status).toBe(200);
    expect(codes).toHaveLength(1);
  });

  it('replaces the earlier code when a new one is requested', async () => {
    const { user, tables, codes, sendCode, verify } = setup();

    await sendCode();
    await sendCode();

    expect(codes).toHaveLength(2);
    expect(tables['verification']).toHaveLength(1);
    expect((await verify(codes[1])).status).toBe(200);
    expect(user['emailVerified']).toBe(true);
  });
});
