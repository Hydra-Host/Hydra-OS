// Proves: the person-name rule holds on the hub sign-up schema and on the library routes that write the same columns.
// Setup: the sign-up schema directly, runBeforeHook with an idle context, and the real handler over a fake Prisma client.
import { APIError } from 'better-auth/api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runBeforeHook } from '../before-hooks';
import { createAuthClient } from '../index';
import { SignUpCompleteBodySchema } from '../sign-up-schemas';
import { buildDatabase, cookieHeader, ORIGIN, tableRows, type Tables } from './sso-fake-database';

const emptyTables = (): Tables => ({
  user: [],
  account: [],
  session: [],
  verification: [],
  member: [],
  ssoProvider: [],
  invitation: [],
});
const fakePrisma = (tables: Tables) =>
  buildDatabase(tables, { user: { image: null, emailVerified: false, twoFactorEnabled: false } });
const hookDeps = { prismaClient: fakePrisma(emptyTables()), verificationOptional: true };
const idleContext = () => ({ internalAdapter: { findVerificationValue: vi.fn() } });

const completeBody = (overrides: Record<string, unknown> = {}) => ({
  email: 'ada@example.com',
  code: '123456',
  password: 'correct horse battery staple',
  firstName: 'Ada',
  lastName: 'Lovelace',
  ...overrides,
});

const refusal = (path: string, body: unknown) =>
  runBeforeHook(hookDeps, { path, body, context: idleContext() }).then(
    () => null,
    (error: unknown) => error,
  );

describe('SignUpCompleteBodySchema person names', () => {
  it.each(['firstName', 'lastName', 'name'])('rejects a direction control and a line break in %s', (field) => {
    expect(SignUpCompleteBodySchema.safeParse(completeBody({ [field]: 'Ada\u202ELovelace' })).success).toBe(false);
    expect(SignUpCompleteBodySchema.safeParse(completeBody({ [field]: 'Ada\nLovelace' })).success).toBe(false);
    expect(SignUpCompleteBodySchema.safeParse(completeBody({ [field]: 'Ada<b>' })).success).toBe(false);
  });

  it('accepts apostrophes, hyphens and non-Latin names', () => {
    const parsed = SignUpCompleteBodySchema.parse(
      completeBody({ firstName: "D'Arcy", lastName: 'Smith-Jones', name: '山田 太郎' }),
    );
    expect(parsed).toMatchObject({ firstName: "D'Arcy", lastName: 'Smith-Jones', name: '山田 太郎' });
  });
});

describe('before hook person names', () => {
  it.each(['/update-user', '/sign-up/email'])('refuses a refused character in each name field of %s', async (path) => {
    for (const field of ['name', 'firstName', 'lastName']) {
      const body = { name: 'Ada Lovelace', firstName: 'Ada', lastName: 'Lovelace', [field]: 'Ada\u202EL\nace' };
      const error = await refusal(path, body);
      expect(error).toBeInstanceOf(APIError);
      expect(error).toMatchObject({ status: 'BAD_REQUEST', body: { code: 'INVALID_NAME_CHARACTERS' } });
      expect(String(error instanceof APIError ? error.body?.message : '')).toContain('U+202E U+000A');
    }
  });

  it.each(['/update-user', '/sign-up/email'])('lets an ordinary name through %s', async (path) => {
    await expect(
      refusal(path, { name: "Siobhán O'Brien", firstName: 'María José', lastName: '山田' }),
    ).resolves.toBeNull();
  });

  it('ignores a body without names and a path that has no name rule', async () => {
    await expect(refusal('/update-user', { image: 'https://example.com/a.png' })).resolves.toBeNull();
    await expect(refusal('/change-password', { name: 'Ada\u202E' })).resolves.toBeNull();
  });
});

describe('legacy sign-up route', () => {
  beforeEach(() => {
    vi.stubEnv('BETTER_AUTH_SECRET', 'x'.repeat(40));
    vi.stubEnv('BETTER_AUTH_URL', ORIGIN);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const harness = () => {
    const tables = emptyTables();
    const prisma = fakePrisma(tables);
    const auth = createAuthClient({
      prismaClient: prisma,
      relaxBreachCheck: true,
      relaxRateLimit: true,
      allowUnverifiedSignUp: true,
      sendVerificationOtp: vi.fn(async () => {}),
      sendExistingAccountNotice: vi.fn(async () => {}),
    });
    const post = (path: string, body: unknown, cookie?: string) =>
      auth.handler(
        new Request(`${ORIGIN}/api/v1/auth${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: ORIGIN, ...(cookie ? { cookie } : {}) },
          body: JSON.stringify(body),
        }),
      );
    return { tables, post };
  };

  const signUp = async (names: Record<string, string>) => {
    const { tables, post } = harness();
    const response = await post('/sign-up/email', {
      email: 'ada@example.com',
      password: 'a-long-unique-passphrase',
      ...names,
    });
    return { status: response.status, body: await response.json(), users: tables.user };
  };

  it('answers 400 and keeps the stored names for an update with a refused character', async () => {
    const { tables, post } = harness();
    const created = await post('/sign-up/email', {
      email: 'ada@example.com',
      password: 'a-long-unique-passphrase',
      name: 'Ada Lovelace',
      firstName: 'Ada',
      lastName: 'Lovelace',
    });
    const cookie = cookieHeader(created);
    const refused = await post('/update-user', { firstName: 'Ada\u202E', lastName: 'Love\nlace' }, cookie);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({
      code: 'INVALID_NAME_CHARACTERS',
      message: expect.stringContaining('First name contains characters that are not allowed: U+202E'),
    });
    expect(tableRows(tables, "user")[0]).toMatchObject({ firstName: 'Ada', lastName: 'Lovelace' });
    const accepted = await post('/update-user', { firstName: "D'Arcy", lastName: '山田' }, cookie);
    expect(accepted.status).toBe(200);
    expect(tableRows(tables, "user")[0]).toMatchObject({ firstName: "D'Arcy", lastName: '山田' });
  });

  it('answers 400 and stores nothing for a name with a refused character', async () => {
    const result = await signUp({ name: 'Ada \u202ELovelace', firstName: 'Ada', lastName: 'Lovelace' });
    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({
      code: 'INVALID_NAME_CHARACTERS',
      message: expect.stringContaining('Name contains characters that are not allowed: U+202E'),
    });
    expect(result.users).toHaveLength(0);
  });

  it('still creates the account for an ordinary name', async () => {
    const result = await signUp({ name: "Ada O'Brien", firstName: 'Ada', lastName: "O'Brien" });
    expect(result.status).toBe(200);
    expect(result.users).toHaveLength(1);
  });
});
