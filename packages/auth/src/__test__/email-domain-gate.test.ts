// Proves: no account, code or email comes into existence for a refused address on any path, and every refusal reads the same.
// Setup: the real better-auth handler over an in-memory fake Prisma client; email callbacks are mocks.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runUserUpdateBeforeHook } from '../before-hooks';
import { createEmailGate, type EmailRejectedEvent } from '../email-domain-gate';
import {
  createAuthClient,
  createEmailDomainPolicy,
  EMAIL_NOT_ALLOWED_CODE,
  EMAIL_NOT_ALLOWED_MESSAGE,
  hashPassword,
  type CreateAuthClientOptions,
} from '../index';
import {
  buildDatabase,
  credentialRow,
  ORIGIN,
  PROVIDER_ID,
  providerRow,
  signInViaSso,
  userRow,
  type Tables,
} from './sso-fake-database';

const PASSWORD = 'correct horse battery staple';
const REFUSAL = {
  status: 400,
  body: { code: EMAIL_NOT_ALLOWED_CODE, message: EMAIL_NOT_ALLOWED_MESSAGE },
};

function setup(overrides: Partial<CreateAuthClientOptions> = {}, seed: Partial<Tables> = {}) {
  const tables: Tables = {
    user: [],
    account: [],
    session: [],
    verification: [],
    member: [],
    ssoProvider: [],
    invitation: [],
    ...seed,
  };
  const prisma = buildDatabase(tables, { user: { image: null, emailVerified: false, twoFactorEnabled: false } });
  const sendSignUpCode = vi.fn(async (_data: { email: string; code: string; expiresIn: number }) => {});
  const sendExistingAccountNotice = vi.fn(async () => {});
  const sendVerificationOtp = vi.fn(async () => {});
  const onEmailRejected = vi.fn(async (_event: EmailRejectedEvent) => {});
  const auth = createAuthClient({
    prismaClient: prisma,
    relaxBreachCheck: true,
    relaxRateLimit: true,
    isEmailDeliveryAvailable: () => true,
    sendSignUpCode,
    sendExistingAccountNotice,
    sendVerificationOtp,
    responseFloorMs: 0,
    emailDomainPolicy: createEmailDomainPolicy({ blockedDomains: ['blocked.example'] }),
    onEmailRejected,
    ...overrides,
  });
  const post = async (path: string, body: unknown) => {
    const response = await auth.handler(
      new Request(`${ORIGIN}/api/v1/auth${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify(body),
      }),
    );
    const body_: unknown = JSON.parse(await response.text());
    return { status: response.status, body: body_ };
  };
  const requestCode = (email: string) => post('/sign-up/request-code', { email });
  const complete = (email: string, code: string) =>
    post('/sign-up/complete', { email, code, password: PASSWORD, firstName: 'Ada', lastName: 'Lovelace' });
  const legacySignUp = (email: string) =>
    post('/sign-up/email', { email, password: PASSWORD, name: 'Ada Lovelace', firstName: 'Ada', lastName: 'Lovelace' });
  const lastCode = () => {
    const last = sendSignUpCode.mock.calls.at(-1)?.[0];
    if (!last) throw new Error('no sign-up code was sent');
    return last.code;
  };
  return {
    tables,
    prisma,
    auth,
    post,
    requestCode,
    complete,
    legacySignUp,
    lastCode,
    sendSignUpCode,
    sendExistingAccountNotice,
    sendVerificationOtp,
    onEmailRejected,
  };
}

beforeEach(() => {
  vi.stubEnv('BETTER_AUTH_SECRET', 'x'.repeat(40));
  vi.stubEnv('BETTER_AUTH_URL', ORIGIN);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('requesting a sign-up code', () => {
  it.each([
    ['a blocked domain', 'probe@euploading.com'],
    ['a blocked domain in capitals with a trailing dot', 'Probe@EUPLOADING.COM.'],
    ['a subdomain of a blocked domain', 'probe@a.b.euploading.com'],
    ['a configured domain', 'probe@blocked.example'],
    ['a disposable domain', 'probe@mailinator.com'],
    ['an IP literal', 'probe@[10.0.0.1]'],
    ['two at signs', 'probe@euploading.com@example.com'],
    ['a Unicode lookalike of the dot', 'probe@euploading。com'],
    ['no domain', 'probe'],
  ])('refuses %s with the one generic answer and queues nothing', async (_name, email) => {
    const { requestCode, tables, sendSignUpCode, sendExistingAccountNotice, sendVerificationOtp } = setup();

    expect(await requestCode(email)).toEqual(REFUSAL);
    expect(sendSignUpCode).not.toHaveBeenCalled();
    expect(sendExistingAccountNotice).not.toHaveBeenCalled();
    expect(sendVerificationOtp).not.toHaveBeenCalled();
    expect(tables['verification']).toHaveLength(0);
    expect(tables['user']).toHaveLength(0);
  });

  it('answers the same for a blocked address that already has an account, and sends it no notice', async () => {
    const { requestCode, tables, sendExistingAccountNotice } = setup(
      {},
      { user: [userRow('user-1', 'probe@euploading.com')] },
    );

    expect(await requestCode('probe@euploading.com')).toEqual(REFUSAL);
    expect(sendExistingAccountNotice).not.toHaveBeenCalled();
    expect(tables['user']).toEqual([userRow('user-1', 'probe@euploading.com')]);
  });

  it.each([['probe@noteuploading.com'], ['probe@euploading.com.evil.example'], ['ada@example.com']])(
    'still sends a code to %s',
    async (email) => {
      const { requestCode, sendSignUpCode, onEmailRejected } = setup();

      expect(await requestCode(email)).toEqual({ status: 200, body: { success: true } });
      expect(sendSignUpCode).toHaveBeenCalledWith(expect.objectContaining({ email }));
      expect(onEmailRejected).not.toHaveBeenCalled();
    },
  );

  it('sends a code to an allow listed domain that a block list also names', async () => {
    const { requestCode, sendSignUpCode } = setup({
      emailDomainPolicy: createEmailDomainPolicy({
        blockedDomains: ['partner.example'],
        allowedDomains: ['partner.example', 'mailinator.com'],
      }),
    });

    expect((await requestCode('ada@partner.example')).status).toBe(200);
    expect((await requestCode('ada@mailinator.com')).status).toBe(200);
    expect(sendSignUpCode).toHaveBeenCalledTimes(2);
  });

  it('sends a code to a disposable domain when that check is off', async () => {
    const { requestCode, sendSignUpCode } = setup({
      emailDomainPolicy: createEmailDomainPolicy({ blockDisposable: false }),
    });

    expect((await requestCode('ada@mailinator.com')).status).toBe(200);
    expect(sendSignUpCode).toHaveBeenCalledWith(expect.objectContaining({ email: 'ada@mailinator.com' }));
    expect(await requestCode('probe@euploading.com')).toEqual(REFUSAL);
  });

  it('reports the reason, the domain and a digest, and never the address', async () => {
    const { requestCode, onEmailRejected } = setup();

    await requestCode('probeq2bzt8j6@a.euploading.com');
    await requestCode('probeq2bzt8j6@mailinator.com');
    await requestCode('probeq2bzt8j6@[10.0.0.1]');

    expect(onEmailRejected.mock.calls.map(([event]) => event)).toEqual([
      {
        flow: 'sign-up',
        reason: 'blocked-domain',
        domain: 'a.euploading.com',
        localPartHash: expect.stringMatching(/^[0-9a-f]{12}$/),
      },
      {
        flow: 'sign-up',
        reason: 'disposable-domain',
        domain: 'mailinator.com',
        localPartHash: expect.stringMatching(/^[0-9a-f]{12}$/),
      },
      { flow: 'sign-up', reason: 'unparsable-address', domain: null, localPartHash: null },
    ]);
    expect(JSON.stringify(onEmailRejected.mock.calls)).not.toContain('probeq2bzt8j6');
  });

  it('still refuses when the report itself fails', async () => {
    const { requestCode } = setup({
      onEmailRejected: async () => {
        throw new Error('audit store is down');
      },
    });

    expect(await requestCode('probe@euploading.com')).toEqual(REFUSAL);
  });

  it('accepts every domain when the host passes no policy', async () => {
    const { requestCode, sendSignUpCode } = setup({ emailDomainPolicy: undefined });

    expect((await requestCode('probe@euploading.com')).status).toBe(200);
    expect(sendSignUpCode).toHaveBeenCalledWith(expect.objectContaining({ email: 'probe@euploading.com' }));
  });

  describe('a host that passes no policy keeps every path as it was', () => {
    const noPolicy = { emailDomainPolicy: undefined };

    it('completes a sign-up on a domain a policy would block', async () => {
      const { requestCode, complete, lastCode, tables, onEmailRejected } = setup(noPolicy);
      await requestCode('probe@euploading.com');

      expect((await complete('probe@euploading.com', lastCode())).status).toBe(200);
      expect(tables['user']).toEqual([expect.objectContaining({ email: 'probe@euploading.com' })]);
      expect(onEmailRejected).not.toHaveBeenCalled();
    });

    it('creates the user on the unverified route and through SSO', async () => {
      const { legacySignUp, tables } = setup({ ...noPolicy, relaxEmailVerification: true });
      const sso = await signInViaSso(
        { sub: 'idp-subject-1', email_verified: true, name: 'Ada Allowed', given_name: 'Ada', email: 'ada@euploading.com' },
        { seed: { ssoProvider: [providerRow({ domain: 'euploading.com' })] } },
      );

      expect((await legacySignUp('probe@mailinator.com')).status).toBe(200);
      expect(tables['user']).toEqual([expect.objectContaining({ email: 'probe@mailinator.com' })]);
      expect(sso.tables['user']).toEqual([expect.objectContaining({ email: 'ada@euploading.com' })]);
    });

    it('answers the disabled email change routes as before, never with the policy refusal', async () => {
      const { post } = setup(noPolicy);

      const response = await post('/change-email', { newEmail: 'probe@euploading.com', otp: '123456' });

      expect(response.body).not.toMatchObject({ code: EMAIL_NOT_ALLOWED_CODE });
    });

    it('runs the user update hook without a database read', async () => {
      const { auth, prisma } = setup(noPolicy);
      const findUnique = vi.spyOn(prisma.user, 'findUnique');
      const before = auth.options.databaseHooks?.user?.update?.before;
      if (!before) throw new Error('the auth client registers no user update hook');

      await expect(
        before({ email: 'ada@euploading.com' }, { request: new Request(`${ORIGIN}/x`) } as never),
      ).resolves.toBeUndefined();
      expect(findUnique).not.toHaveBeenCalled();
    });
  });
});

describe('an address on a reserved operator domain', () => {
  const reserved = { emailDomainPolicy: createEmailDomainPolicy({ reservedDomains: ['operator.example'] }) };

  it.each([['staff@operator.example'], ['staff@eu.operator.example'], ['Staff@OPERATOR.example.']])(
    'gets no sign-up code as %s',
    async (email) => {
      const { requestCode, sendSignUpCode, onEmailRejected } = setup(reserved);

      expect(await requestCode(email)).toEqual(REFUSAL);
      expect(sendSignUpCode).not.toHaveBeenCalled();
      expect(onEmailRejected).toHaveBeenCalledWith(expect.objectContaining({ reason: 'reserved-domain' }));
    },
  );

  it('cannot complete a sign-up or use the unverified route', async () => {
    const verifyFirst = setup(reserved);
    const unverified = setup({ ...reserved, relaxEmailVerification: true });

    expect(await verifyFirst.complete('staff@operator.example', '123456')).toEqual(REFUSAL);
    expect(await unverified.legacySignUp('staff@operator.example')).toEqual(REFUSAL);
    expect(verifyFirst.tables['user']).toHaveLength(0);
    expect(unverified.tables['user']).toHaveLength(0);
  });

  it('cannot become the new address of an account', async () => {
    const { post } = setup(reserved);

    expect(await post('/change-email', { newEmail: 'staff@operator.example' })).toEqual(REFUSAL);
  });

  it('is still created by the hub itself', async () => {
    const { auth, tables } = setup({ ...reserved, relaxEmailVerification: true });

    await auth.api.signUpEmail({
      body: { email: 'owner@operator.example', password: PASSWORD, name: 'Own Er', firstName: 'Own', lastName: 'Er' },
    });

    expect(tables['user']).toEqual([expect.objectContaining({ email: 'owner@operator.example' })]);
  });
});

describe('creating the account', () => {
  it('refuses to complete a sign-up for a blocked address and creates no user', async () => {
    const { complete, tables } = setup();

    expect(await complete('probe@euploading.com', '123456')).toEqual(REFUSAL);
    expect(tables['user']).toHaveLength(0);
    expect(tables['account']).toHaveLength(0);
  });

  it('refuses a domain that was blocked after its code went out', async () => {
    const open = setup({ emailDomainPolicy: createEmailDomainPolicy() });
    await open.requestCode('ada@late.example');
    const closed = setup(
      { emailDomainPolicy: createEmailDomainPolicy({ blockedDomains: ['late.example'] }) },
      { verification: open.tables['verification'] },
    );

    expect(await closed.complete('ada@late.example', open.lastCode())).toEqual(REFUSAL);
    expect(closed.tables['user']).toHaveLength(0);
  });

  it('completes a sign-up for an address no list names', async () => {
    const { requestCode, complete, lastCode, tables } = setup();
    await requestCode('ada@example.com');

    expect((await complete('ada@example.com', lastCode())).status).toBe(200);
    expect(tables['user']).toEqual([expect.objectContaining({ email: 'ada@example.com', emailVerified: true })]);
  });

  it.each([['probe@euploading.com'], ['probe@mailinator.com'], ['probe@euploading.com@example.com']])(
    'refuses %s on the unverified sign-up route and creates no user',
    async (email) => {
      const { legacySignUp, tables, sendVerificationOtp } = setup({ relaxEmailVerification: true });

      expect(await legacySignUp(email)).toEqual(REFUSAL);
      expect(tables['user']).toHaveLength(0);
      expect(sendVerificationOtp).not.toHaveBeenCalled();
    },
  );

  it('lets the hub itself create a seeded account on a blocked domain', async () => {
    const { auth, tables, onEmailRejected } = setup({ relaxEmailVerification: true });

    await auth.api.signUpEmail({
      body: { email: 'seed@euploading.com', password: PASSWORD, name: 'Seed User', firstName: 'Seed', lastName: 'User' },
    });

    expect(tables['user']).toEqual([expect.objectContaining({ email: 'seed@euploading.com' })]);
    expect(onEmailRejected).not.toHaveBeenCalled();
  });
});

describe('a first SSO sign-in', () => {
  const claims = { sub: 'idp-subject-1', email_verified: true, name: 'Ada Allowed', given_name: 'Ada' };
  const policy = createEmailDomainPolicy();

  it('creates no user for a blocked address and reports it as a user creation', async () => {
    const onEmailRejected = vi.fn();
    const { callback, tables } = await signInViaSso(
      { ...claims, email: 'ada@euploading.com' },
      {
        seed: { ssoProvider: [providerRow({ domain: 'euploading.com' })] },
        authOptions: { emailDomainPolicy: policy, onEmailRejected },
      },
    );

    expect(callback.status).toBe(302);
    expect(callback.headers.getSetCookie().join(';')).not.toContain('session_token');
    expect(tables['user']).toHaveLength(0);
    expect(tables['session']).toHaveLength(0);
    expect(onEmailRejected).toHaveBeenCalledWith(
      expect.objectContaining({ flow: 'user-create', reason: 'blocked-domain', domain: 'euploading.com' }),
    );
  });

  it.each([[false], [true]])(
    'creates the user when the provider is exempt (shared callback: %s)',
    async (sharedCallback) => {
      const isEmailPolicyExemptSsoProvider = vi.fn(async (providerId: string) => providerId === PROVIDER_ID);
      const { tables } = await signInViaSso(
        { ...claims, email: 'ada@euploading.com' },
        {
          sharedCallback,
          seed: { ssoProvider: [providerRow({ domain: 'euploading.com' })] },
          authOptions: { emailDomainPolicy: policy, isEmailPolicyExemptSsoProvider },
        },
      );

      expect(isEmailPolicyExemptSsoProvider).toHaveBeenCalledWith(PROVIDER_ID);
      expect(tables['user']).toEqual([expect.objectContaining({ email: 'ada@euploading.com' })]);
    },
  );

  it('creates no user for an operator address that a customer provider asserts', async () => {
    const onEmailRejected = vi.fn();
    const { tables } = await signInViaSso(
      { ...claims, email: 'staff@operator.example' },
      {
        seed: { ssoProvider: [providerRow({ domain: 'operator.example' })] },
        authOptions: {
          emailDomainPolicy: createEmailDomainPolicy({ reservedDomains: ['operator.example'] }),
          isEmailPolicyExemptSsoProvider: async () => false,
          onEmailRejected,
        },
      },
    );

    expect(tables['user']).toHaveLength(0);
    expect(onEmailRejected).toHaveBeenCalledWith(expect.objectContaining({ reason: 'reserved-domain' }));
  });

  it('creates the user for an operator address that the operator provider asserts', async () => {
    const { tables } = await signInViaSso(
      { ...claims, email: 'staff@operator.example' },
      {
        seed: { ssoProvider: [providerRow({ domain: 'operator.example' })] },
        authOptions: {
          emailDomainPolicy: createEmailDomainPolicy({ reservedDomains: ['operator.example'] }),
          isEmailPolicyExemptSsoProvider: async (providerId) => providerId === PROVIDER_ID,
        },
      },
    );

    expect(tables['user']).toEqual([expect.objectContaining({ email: 'staff@operator.example' })]);
  });

  it('creates no user for an asserted address with two at signs that ends in another domain', async () => {
    const { tables } = await signInViaSso(
      { ...claims, email: 'staff@acme.test@operator.example' },
      { authOptions: { emailDomainPolicy: policy } },
    );

    expect(tables['user']).toHaveLength(0);
  });

  it('creates the user for an address no list names', async () => {
    const { tables } = await signInViaSso(
      { ...claims, email: 'ada@acme.test' },
      { authOptions: { emailDomainPolicy: policy } },
    );

    expect(tables['user']).toEqual([expect.objectContaining({ email: 'ada@acme.test' })]);
  });
});

describe('an account that existed before its domain was listed', () => {
  it('still signs in with its password and keeps its row unchanged', async () => {
    const existing = userRow('user-1', 'probeq2bzt8j6@euploading.com');
    const { post, tables, onEmailRejected } = setup(
      {},
      { user: [{ ...existing }], account: [credentialRow('user-1', await hashPassword(PASSWORD))] },
    );

    const signIn = await post('/sign-in/email', { email: 'probeq2bzt8j6@euploading.com', password: PASSWORD });

    expect(signIn.status).toBe(200);
    expect(tables['session']).toHaveLength(1);
    expect(tables['user']).toEqual([existing]);
    expect(onEmailRejected).not.toHaveBeenCalled();
  });
});

describe('changing an email address', () => {
  it('refuses a blocked new address on /change-email', async () => {
    const { post, onEmailRejected } = setup();

    expect(await post('/change-email', { newEmail: 'probe@euploading.com', otp: '123456' })).toEqual(REFUSAL);
    expect(onEmailRejected).toHaveBeenCalledWith(expect.objectContaining({ flow: 'email-change' }));
  });

  describe('the user update hook as the auth client registers it', () => {
    const registered = () => {
      const context = setup();
      const before = context.auth.options.databaseHooks?.user?.update?.before;
      if (!before) throw new Error('the auth client registers no user update hook');
      return { ...context, before };
    };
    const httpContext = () => ({ request: new Request(`${ORIGIN}/api/v1/auth/update-user`) });

    it('refuses a blocked address when the write comes from a request', async () => {
      const { before, onEmailRejected } = registered();

      await expect(before({ email: 'ada@euploading.com' }, httpContext() as never)).rejects.toMatchObject({
        statusCode: 400,
        body: REFUSAL.body,
      });
      expect(onEmailRejected).toHaveBeenCalledWith(expect.objectContaining({ flow: 'email-change' }));
    });

    it('passes the same write from the hub itself, and a write with no address', async () => {
      const { before, onEmailRejected } = registered();

      await expect(before({ email: 'ada@euploading.com' }, null)).resolves.toBeUndefined();
      await expect(before({}, httpContext() as never)).resolves.toBeUndefined();
      expect(onEmailRejected).not.toHaveBeenCalled();
    });
  });

  describe('the user update hook', () => {
    const request = { request: new Request(`${ORIGIN}/api/v1/auth/update-user`) };
    const hookWith = (users: Tables['user']) => {
      const tables: Tables = { user: users ?? [] };
      const onRejected = vi.fn();
      const emailGate = createEmailGate({ policy: createEmailDomainPolicy(), onRejected });
      return {
        onRejected,
        run: (user: { email?: unknown }, context: { request?: unknown } | null = request) =>
          runUserUpdateBeforeHook({ prismaClient: buildDatabase(tables), emailGate }, user, context),
      };
    };

    it('refuses a write that attaches a blocked address', async () => {
      const { run, onRejected } = hookWith([userRow('user-1', 'ada@example.com')]);

      await expect(run({ email: 'ada@euploading.com' })).rejects.toMatchObject({
        statusCode: 400,
        body: REFUSAL.body,
      });
      expect(onRejected).toHaveBeenCalledWith(expect.objectContaining({ flow: 'email-change' }));
    });

    it('lets an existing account on a blocked domain keep its address', async () => {
      const { run } = hookWith([userRow('user-1', 'probe@euploading.com')]);

      await expect(run({ email: 'probe@euploading.com' })).resolves.toBeUndefined();
    });

    it('ignores a write that carries no address, an allowed one, or comes from the hub itself', async () => {
      const { run, onRejected } = hookWith([]);

      await expect(run({})).resolves.toBeUndefined();
      await expect(run({ email: 'ada@example.com' })).resolves.toBeUndefined();
      await expect(run({ email: 'ada@euploading.com' }, null)).resolves.toBeUndefined();
      expect(onRejected).not.toHaveBeenCalled();
    });
  });
});
