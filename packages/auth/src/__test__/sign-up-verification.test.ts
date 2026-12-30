// Proves: password sign-up is verify-first, closed on the legacy route, fail-closed without email, and opt-in for installs without it.
// Setup: the real better-auth handler over an in-memory fake Prisma client; email callbacks are mocks.
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { createAuthClient, hashPassword, type CreateAuthClientOptions } from '../index';
import { PASSWORD_COMPROMISED_CODE, SIGN_UP_CODE_RESEND_COOLDOWN_SECONDS } from '../sign-up-schemas';
import { buildDatabase, type Row, type Tables } from './sso-fake-database';

const ORIGIN = 'http://localhost:3000';
const PASSWORD = 'correct horse battery staple';
const jsonBody = z.record(z.string(), z.unknown());
const completeBody = z.object({ token: z.string(), user: z.object({ email: z.string(), emailVerified: z.boolean() }) });

function fakeTables(seed: Partial<Tables> = {}): Tables {
  return {
    user: [],
    account: [],
    session: [],
    verification: [],
    member: [],
    ssoProvider: [],
    invitation: [],
    ...seed,
  };
}

function setup(overrides: Partial<CreateAuthClientOptions> = {}, seed: Partial<Tables> = {}) {
  const tables = fakeTables(seed);
  const prisma = buildDatabase(tables, { user: { image: null, emailVerified: false, twoFactorEnabled: false } });
  const sendSignUpCode = vi.fn(async (_data: { email: string; code: string; expiresIn: number }) => {});
  const sendExistingAccountNotice = vi.fn(async () => {});
  const sendVerificationOtp = vi.fn(async () => {});
  const emailAvailable = { value: true };
  const auth = createAuthClient({
    prismaClient: prisma,
    relaxBreachCheck: true,
    relaxRateLimit: true,
    isEmailDeliveryAvailable: () => emailAvailable.value,
    sendSignUpCode,
    sendExistingAccountNotice,
    sendVerificationOtp,
    responseFloorMs: 0,
    ...overrides,
  });
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await auth.handler(
      new Request(`${ORIGIN}/api/v1/auth${path}`, {
        method,
        headers: { 'content-type': 'application/json', origin: ORIGIN, ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    const text = await response.text();
    return { status: response.status, setCookie: response.headers.get('set-cookie'), text };
  };
  const post = (path: string, body: unknown, headers?: Record<string, string>) => call('POST', path, body, headers);
  const requestCode = (email: string) => post('/sign-up/request-code', { email });
  const complete = (email: string, code: string, extra: Record<string, unknown> = {}) =>
    post('/sign-up/complete', { email, code, password: PASSWORD, firstName: 'Ada', lastName: 'Lovelace', ...extra });
  const lastCode = () => {
    const calls = sendSignUpCode.mock.calls;
    const last = calls[calls.length - 1]?.[0];
    if (!last) throw new Error('no sign-up code was sent');
    return last.code;
  };
  const legacySignUp = (email: string) =>
    post('/sign-up/email', {
      email,
      password: PASSWORD,
      name: 'Ada Lovelace',
      firstName: 'Ada',
      lastName: 'Lovelace',
    });
  return {
    tables,
    prisma,
    auth,
    emailAvailable,
    sendSignUpCode,
    sendExistingAccountNotice,
    sendVerificationOtp,
    call,
    post,
    requestCode,
    complete,
    lastCode,
    legacySignUp,
  };
}

const modeOf = async (call: ReturnType<typeof setup>['call']) =>
  z.object({ mode: z.string() }).parse(JSON.parse((await call('GET', '/sign-up/mode')).text)).mode;

const wrongCode = (code: string) => (code === '000000' ? '111111' : '000000');

beforeEach(() => {
  vi.stubEnv('BETTER_AUTH_SECRET', 'x'.repeat(40));
  vi.stubEnv('BETTER_AUTH_URL', ORIGIN);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('sign-up mode', () => {
  it('is verify-first when email can be delivered', async () => {
    const { call } = setup();
    expect(await modeOf(call)).toBe('verify-first');
  });

  it('is unavailable when no email can be delivered', async () => {
    const { call, emailAvailable } = setup();
    emailAvailable.value = false;
    expect(await modeOf(call)).toBe('unavailable');
  });

  it('is unverified under the operator opt-in, with or without email', async () => {
    const { call, emailAvailable } = setup({ allowUnverifiedSignUp: true });
    expect(await modeOf(call)).toBe('unverified');
    emailAvailable.value = false;
    expect(await modeOf(call)).toBe('unverified');
  });

  it('is unverified under the local-dev bypass', async () => {
    const { call, emailAvailable } = setup({ relaxEmailVerification: true });
    emailAvailable.value = false;
    expect(await modeOf(call)).toBe('unverified');
  });

  it('does not mount the endpoints when the host supplies no email delivery probe', async () => {
    const { call } = setup({ isEmailDeliveryAvailable: undefined });
    expect((await call('GET', '/sign-up/mode')).status).toBe(404);
  });
});

describe('verify-first sign-up', () => {
  it('stores only a hashed code and sends it once', async () => {
    const { tables, requestCode, sendSignUpCode, lastCode } = setup();

    const response = await requestCode('Ada@Example.com');

    expect(response.status).toBe(200);
    expect(JSON.parse(response.text)).toEqual({ success: true });
    expect(sendSignUpCode).toHaveBeenCalledTimes(1);
    expect(sendSignUpCode.mock.calls[0]?.[0]).toMatchObject({ email: 'ada@example.com', expiresIn: 300 });
    expect(tables.verification).toHaveLength(1);
    expect(JSON.stringify(tables.verification)).not.toContain(lastCode());
    expect(tables.user).toHaveLength(0);
    expect(tables.account).toHaveLength(0);
  });

  it('creates a verified user, a credential and a session only once the code is proven', async () => {
    const { tables, requestCode, complete, lastCode } = setup();
    await requestCode('ada@example.com');

    const response = await complete('ada@example.com', lastCode());

    expect(response.status).toBe(200);
    const body = completeBody.parse(JSON.parse(response.text));
    expect(body.user).toMatchObject({ email: 'ada@example.com', emailVerified: true });
    expect(body.token.length).toBeGreaterThan(0);
    expect(response.setCookie).toContain('session_token');
    expect(tables.user).toHaveLength(1);
    expect(tables.user?.[0]).toMatchObject({ firstName: 'Ada', lastName: 'Lovelace', emailVerified: true });
    expect(tables.account).toHaveLength(1);
    expect(tables.account?.[0]).toMatchObject({ providerId: 'credential' });
    expect(tables.session).toHaveLength(1);
    expect(tables.verification).toHaveLength(0);
  });

  it('lets the new account sign in with its password', async () => {
    const { requestCode, complete, lastCode, post } = setup();
    await requestCode('ada@example.com');
    await complete('ada@example.com', lastCode());

    const signIn = await post('/sign-in/email', { email: 'ada@example.com', password: PASSWORD });

    expect(signIn.status).toBe(200);
  });

  it('rejects a wrong code and creates nothing', async () => {
    const { tables, requestCode, complete, lastCode } = setup();
    await requestCode('ada@example.com');

    const response = await complete('ada@example.com', wrongCode(lastCode()));

    expect(response.status).toBe(400);
    expect(jsonBody.parse(JSON.parse(response.text)).code).toBe('INVALID_OR_EXPIRED_CODE');
    expect(tables.user).toHaveLength(0);
    expect(tables.account).toHaveLength(0);
  });

  it('burns the code after three wrong attempts', async () => {
    const { tables, requestCode, complete, lastCode } = setup();
    await requestCode('ada@example.com');
    const code = lastCode();

    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect((await complete('ada@example.com', wrongCode(code))).status).toBe(400);
    }
    const afterBurn = await complete('ada@example.com', code);

    expect(afterBurn.status).toBe(400);
    expect(tables.user).toHaveLength(0);
    expect(tables.verification).toHaveLength(0);
  });

  it('still accepts the right code after fewer than three wrong attempts', async () => {
    const { tables, requestCode, complete, lastCode } = setup();
    await requestCode('ada@example.com');
    const code = lastCode();
    await complete('ada@example.com', wrongCode(code));
    await complete('ada@example.com', wrongCode(code));

    expect((await complete('ada@example.com', code)).status).toBe(200);
    expect(tables.user).toHaveLength(1);
  });

  it('rejects an expired code', async () => {
    const { tables, requestCode, complete, lastCode } = setup();
    await requestCode('ada@example.com');
    const code = lastCode();
    const row: Row | undefined = tables.verification?.[0];
    if (!row) throw new Error('expected a verification row');
    row.expiresAt = new Date(Date.now() - 1000);

    const response = await complete('ada@example.com', code);

    expect(response.status).toBe(400);
    expect(tables.user).toHaveLength(0);
  });

  it('rejects a replayed code', async () => {
    const { tables, requestCode, complete, lastCode } = setup();
    await requestCode('ada@example.com');
    const code = lastCode();
    await complete('ada@example.com', code);

    const replay = await complete('ada@example.com', code, { password: 'another long passphrase!' });

    expect(replay.status).toBe(400);
    expect(tables.user).toHaveLength(1);
    expect(tables.account).toHaveLength(1);
  });

  it('creates one user when the same code is submitted concurrently', async () => {
    const { tables, requestCode, complete, lastCode } = setup();
    await requestCode('ada@example.com');
    const code = lastCode();

    const responses = await Promise.all([complete('ada@example.com', code), complete('ada@example.com', code)]);

    expect(responses.filter((response) => response.status === 200)).toHaveLength(1);
    expect(tables.user).toHaveLength(1);
    expect(tables.account).toHaveLength(1);
  });

  it('refuses a password below the minimum length without burning the code', async () => {
    const { tables, requestCode, complete, lastCode } = setup();
    await requestCode('ada@example.com');
    const code = lastCode();

    const tooShort = await complete('ada@example.com', code, { password: 'short' });
    const retry = await complete('ada@example.com', code);

    expect(tooShort.status).toBe(400);
    expect(retry.status).toBe(200);
    expect(tables.user).toHaveLength(1);
  });

  it('refuses a password above the maximum length without burning the code', async () => {
    const { tables, requestCode, complete, lastCode } = setup();
    await requestCode('ada@example.com');
    const code = lastCode();

    const tooLong = await complete('ada@example.com', code, { password: 'a'.repeat(73) });
    const retry = await complete('ada@example.com', code);

    expect(tooLong.status).toBe(400);
    expect(jsonBody.parse(JSON.parse(tooLong.text)).code).toBe('PASSWORD_TOO_LONG');
    expect(retry.status).toBe(200);
    expect(tables.user).toHaveLength(1);
  });

  it('refuses a refused character in a name without burning the code', async () => {
    const { tables, requestCode, complete, lastCode } = setup();
    await requestCode('ada@example.com');
    const code = lastCode();

    const refused = await complete('ada@example.com', code, { firstName: 'Ada\u202E' });
    const retry = await complete('ada@example.com', code);

    expect(refused.status).toBe(400);
    expect(jsonBody.parse(JSON.parse(refused.text))).toMatchObject({
      code: 'VALIDATION_ERROR',
      message: '[body.firstName] First name contains characters that are not allowed: U+202E',
    });
    expect(retry.status).toBe(200);
    expect(tables.user).toHaveLength(1);
  });

  it.each([
    ['firstName', 'First name'],
    ['lastName', 'Last name'],
    ['name', 'Name'],
  ])('refuses a blank %s without burning the code', async (field, label) => {
    const { tables, requestCode, complete, lastCode } = setup();
    await requestCode('ada@example.com');
    const code = lastCode();

    const blank = await complete('ada@example.com', code, { [field]: '   ' });
    const retry = await complete('ada@example.com', code);

    expect(blank.status).toBe(400);
    expect(jsonBody.parse(JSON.parse(blank.text))).toMatchObject({
      code: 'VALIDATION_ERROR',
      message: `[body.${field}] ${label} is required`,
    });
    expect(retry.status).toBe(200);
    expect(tables.user).toHaveLength(1);
  });

  it('requires both names', async () => {
    const { tables, requestCode, lastCode, post } = setup();
    await requestCode('ada@example.com');

    const response = await post('/sign-up/complete', {
      email: 'ada@example.com',
      code: lastCode(),
      password: PASSWORD,
      firstName: 'Ada',
    });

    expect(response.status).toBe(400);
    expect(tables.user).toHaveLength(0);
  });

  it('answers the same for a user created while the code was outstanding', async () => {
    const { tables, prisma, requestCode, complete, lastCode } = setup();
    await requestCode('ada@example.com');
    await prisma.user.create({
      data: { id: 'raced', email: 'ada@example.com', name: 'Ada', firstName: 'Ada', lastName: 'Lovelace' },
    });

    const response = await complete('ada@example.com', lastCode());

    expect(response.status).toBe(400);
    expect(jsonBody.parse(JSON.parse(response.text)).code).toBe('INVALID_OR_EXPIRED_CODE');
    expect(tables.account).toHaveLength(0);
  });

  it('suppresses a second code inside the cooldown', async () => {
    const { tables, requestCode, sendSignUpCode } = setup();

    const first = await requestCode('ada@example.com');
    const second = await requestCode('ada@example.com');

    expect(second.status).toBe(200);
    expect(second.text).toBe(first.text);
    expect(sendSignUpCode).toHaveBeenCalledTimes(1);
    expect(tables.verification).toHaveLength(1);
  });

  it('reissues a code once the cooldown has elapsed', async () => {
    const { tables, requestCode, complete, lastCode, sendSignUpCode } = setup();
    await requestCode('ada@example.com');
    const first = lastCode();
    const row: Row | undefined = tables.verification?.[0];
    if (!row) throw new Error('expected a verification row');
    row.createdAt = new Date(Date.now() - (SIGN_UP_CODE_RESEND_COOLDOWN_SECONDS + 1) * 1000);

    await requestCode('ada@example.com');
    const second = lastCode();

    expect(sendSignUpCode).toHaveBeenCalledTimes(2);
    expect(tables.verification).toHaveLength(1);
    expect((await complete('ada@example.com', first === second ? wrongCode(second) : first)).status).toBe(400);
    expect((await complete('ada@example.com', second)).status).toBe(200);
  });

  it('stays silent about delivery failures and drops the undelivered code', async () => {
    const sendSignUpCode = vi
      .fn<(data: { email: string; code: string; expiresIn: number }) => Promise<void>>()
      .mockRejectedValueOnce(new Error('smtp unavailable'))
      .mockResolvedValue(undefined);
    const { tables, requestCode } = setup({ sendSignUpCode });

    const response = await requestCode('ada@example.com');

    expect(response.status).toBe(200);
    expect(JSON.parse(response.text)).toEqual({ success: true });
    expect(tables.verification).toHaveLength(0);

    await requestCode('ada@example.com');
    expect(sendSignUpCode).toHaveBeenCalledTimes(2);
    expect(tables.verification).toHaveLength(1);
  });

  it.each([
    ['a fresh address', 'new@example.com'],
    ['an existing account', 'ada@example.com'],
  ])('holds the response floor for %s', async (_label, email) => {
    const { requestCode } = setup(
      { responseFloorMs: 150 },
      { user: [{ id: 'u1', email: 'ada@example.com', name: 'Ada', firstName: 'Ada', lastName: 'Lovelace' }] },
    );
    const started = Date.now();

    await requestCode(email);

    expect(Date.now() - started).toBeGreaterThanOrEqual(140);
  });
});

describe('breached password screening on completion', () => {
  const BREACHED = 'Password123!';
  const suffix = createHash('sha1').update(BREACHED).digest('hex').toUpperCase().slice(5);

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('rejects a breached password without creating anything or burning the code', async () => {
    const lookup = vi.fn(async () => new Response(`${suffix}:12345\n`, { status: 200 }));
    vi.stubGlobal('fetch', lookup);
    const { tables, requestCode, complete, lastCode } = setup({ relaxBreachCheck: false });
    await requestCode('ada@example.com');
    const code = lastCode();

    const rejected = await complete('ada@example.com', code, { password: BREACHED });

    expect(rejected.status).toBe(400);
    expect(jsonBody.parse(JSON.parse(rejected.text)).code).toBe(PASSWORD_COMPROMISED_CODE);
    expect(lookup).toHaveBeenCalled();
    expect(tables.user).toHaveLength(0);
    expect(tables.account).toHaveLength(0);
    expect(tables.verification).toHaveLength(1);

    const accepted = await complete('ada@example.com', code, { password: 'a different long passphrase' });
    expect(accepted.status).toBe(200);
  });
});

describe('breached password screening against enumeration', () => {
  const BREACHED = 'Password123!';
  const suffix = createHash('sha1').update(BREACHED).digest('hex').toUpperCase().slice(5);

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('rejects a breached password identically for a registered and a new address', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(`${suffix}:12345\n`, { status: 200 })),
    );
    const { complete } = setup(
      { relaxBreachCheck: false },
      { user: [{ id: 'u1', email: 'ada@example.com', name: 'Ada', firstName: 'Ada', lastName: 'Lovelace' }] },
    );

    const registered = await complete('ada@example.com', '000000', { password: BREACHED });
    const fresh = await complete('new@example.com', '000000', { password: BREACHED });

    expect(registered.status).toBe(400);
    expect(jsonBody.parse(JSON.parse(registered.text)).code).toBe(PASSWORD_COMPROMISED_CODE);
    expect(fresh.status).toBe(400);
    expect(fresh.text).toBe(registered.text);
  });
});

describe('sign-up for an address that already has an account', () => {
  const seedUser = { id: 'u1', email: 'ada@example.com', name: 'Ada Lovelace', firstName: 'Ada', lastName: 'Lovelace' };

  it('returns the same response as a new address and emails the owner instead of a code', async () => {
    const { requestCode, sendSignUpCode, sendExistingAccountNotice, tables } = setup({}, { user: [{ ...seedUser }] });

    const fresh = await requestCode('new@example.com');
    const existing = await requestCode('ada@example.com');

    expect(existing.status).toBe(fresh.status);
    expect(existing.text).toBe(fresh.text);
    expect(sendSignUpCode).toHaveBeenCalledTimes(1);
    expect(sendSignUpCode.mock.calls[0]?.[0].email).toBe('new@example.com');
    expect(sendExistingAccountNotice).toHaveBeenCalledWith({
      user: { email: 'ada@example.com', name: 'Ada Lovelace' },
    });
    expect(tables.verification).toHaveLength(1);
  });

  it('keeps the generic response when the notice throws', async () => {
    const { requestCode } = setup(
      {
        sendExistingAccountNotice: vi.fn(() => {
          throw new Error('smtp unavailable');
        }),
      },
      { user: [{ ...seedUser }] },
    );

    const response = await requestCode('ada@example.com');

    expect(response.status).toBe(200);
    expect(JSON.parse(response.text)).toEqual({ success: true });
  });
});

describe('sign-up without email delivery', () => {
  it('fails closed on both endpoints and the legacy route, creating nothing', async () => {
    const { tables, emailAvailable, requestCode, complete, legacySignUp, sendSignUpCode } = setup();
    emailAvailable.value = false;

    const request = await requestCode('ada@example.com');
    const finish = await complete('ada@example.com', '123456');
    const legacy = await legacySignUp('ada@example.com');

    expect(request.status).toBe(503);
    expect(jsonBody.parse(JSON.parse(request.text)).code).toBe('SIGN_UP_EMAIL_NOT_CONFIGURED');
    expect(finish.status).toBe(503);
    expect(legacy.status).toBe(403);
    expect(sendSignUpCode).not.toHaveBeenCalled();
    expect(tables.user).toHaveLength(0);
    expect(tables.account).toHaveLength(0);
    expect(tables.verification).toHaveLength(0);
  });

  it('takes effect per request when delivery becomes available', async () => {
    const { emailAvailable, requestCode } = setup();
    emailAvailable.value = false;
    expect((await requestCode('ada@example.com')).status).toBe(503);

    emailAvailable.value = true;

    expect((await requestCode('ada@example.com')).status).toBe(200);
  });

  it('still lets an existing account sign in and keeps SSO untouched', async () => {
    const passwordHash = await hashPassword(PASSWORD);
    const { emailAvailable, post } = setup(
      {},
      {
        user: [
          {
            id: 'u1',
            email: 'ada@example.com',
            name: 'Ada',
            firstName: 'Ada',
            lastName: 'Lovelace',
            emailVerified: true,
          },
        ],
        account: [{ id: 'a1', userId: 'u1', providerId: 'credential', accountId: 'u1', password: passwordHash }],
      },
    );
    emailAvailable.value = false;

    const signIn = await post('/sign-in/email', { email: 'ada@example.com', password: PASSWORD });

    expect(signIn.status).toBe(200);
  });
});

describe('legacy sign-up route', () => {
  it('is closed by default and creates nothing', async () => {
    const { tables, legacySignUp } = setup();

    const response = await legacySignUp('ada@example.com');

    expect(response.status).toBe(403);
    expect(jsonBody.parse(JSON.parse(response.text)).code).toBe('SIGN_UP_REQUIRES_EMAIL_VERIFICATION');
    expect(tables.user).toHaveLength(0);
    expect(tables.account).toHaveLength(0);
  });

  it('stays open under the local-dev bypass and returns a session', async () => {
    const { tables, legacySignUp } = setup({ relaxEmailVerification: true });

    const response = await legacySignUp('ada@example.com');

    expect(response.status).toBe(200);
    expect(completeBody.safeParse(JSON.parse(response.text)).success).toBe(true);
    expect(tables.account).toHaveLength(1);
  });

  it('opens only under the operator opt-in and mints an unverified user', async () => {
    const { tables, legacySignUp } = setup({ allowUnverifiedSignUp: true });

    const response = await legacySignUp('ada@example.com');

    expect(response.status).toBe(200);
    expect(tables.user?.[0]).toMatchObject({ emailVerified: false });
    expect(tables.account).toHaveLength(1);
  });

  it('keeps the code endpoints inert under the opt-in', async () => {
    const { requestCode, complete } = setup({ allowUnverifiedSignUp: true });

    expect((await requestCode('ada@example.com')).status).toBe(409);
    expect((await complete('ada@example.com', '123456')).status).toBe(409);
  });

  it('is closed when the opt-in is explicitly off', async () => {
    const { legacySignUp } = setup({ allowUnverifiedSignUp: false });
    expect((await legacySignUp('ada@example.com')).status).toBe(403);
  });
});

describe('legacy unverified accounts', () => {
  it('keep the email-not-verified recovery path on sign-in', async () => {
    const passwordHash = await hashPassword(PASSWORD);
    const { post, sendVerificationOtp } = setup(
      {},
      {
        user: [
          {
            id: 'u1',
            email: 'ada@example.com',
            name: 'Ada',
            firstName: 'Ada',
            lastName: 'Lovelace',
            emailVerified: false,
          },
        ],
        account: [{ id: 'a1', userId: 'u1', providerId: 'credential', accountId: 'u1', password: passwordHash }],
      },
    );

    const signIn = await post('/sign-in/email', { email: 'ada@example.com', password: PASSWORD });

    expect(signIn.status).toBe(403);
    expect(jsonBody.parse(JSON.parse(signIn.text)).code).toBe('EMAIL_NOT_VERIFIED');

    const resend = await post('/email-otp/send-verification-otp', {
      email: 'ada@example.com',
      type: 'email-verification',
    });

    expect(resend.status).toBe(200);
    expect(sendVerificationOtp).toHaveBeenCalledTimes(1);
  });
});

describe('rate limits', () => {
  it('limits request-code to three per minute per client address', async () => {
    const { post } = setup({ relaxRateLimit: false });
    const headers = { 'x-brokkr-client-ip': '203.0.113.9' };

    const statuses: number[] = [];
    for (let attempt = 0; attempt < 4; attempt += 1) {
      statuses.push((await post('/sign-up/request-code', { email: `user${attempt}@example.com` }, headers)).status);
    }

    expect(statuses).toEqual([200, 200, 200, 429]);
  });

  it('limits complete to five per minute per client address', async () => {
    const { post } = setup({ relaxRateLimit: false });
    const headers = { 'x-brokkr-client-ip': '203.0.113.10' };

    const statuses: number[] = [];
    for (let attempt = 0; attempt < 6; attempt += 1) {
      statuses.push(
        (
          await post(
            '/sign-up/complete',
            { email: 'ada@example.com', code: '123456', password: PASSWORD, firstName: 'Ada', lastName: 'L' },
            headers,
          )
        ).status,
      );
    }

    expect(statuses).toEqual([400, 400, 400, 400, 400, 429]);
  });
});
