import { createPrismaClient, type PrismaClient } from '@repo/database';
import type { BetterAuthPlugin } from 'better-auth';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { createAuthClient } from '../index';

const emailOtpOptionsSchema = z.object({
  options: z.object({
    disableSignUp: z.boolean().optional(),
    sendVerificationOnSignUp: z.boolean().optional(),
    rateLimit: z.object({ window: z.number(), max: z.number() }).optional(),
    storeOTP: z.string().optional(),
  }),
});

function emailOtpOptions(auth: ReturnType<typeof createAuthClient>) {
  const plugin = auth.options.plugins?.find((candidate) => candidate.id === 'email-otp');
  return emailOtpOptionsSchema.parse(plugin).options;
}

function hasPlugin(auth: ReturnType<typeof createAuthClient>, id: string): boolean {
  return auth.options.plugins?.some((candidate) => candidate.id === id) ?? false;
}

describe('email verification gate', () => {
  it('requires email verification by default', () => {
    const auth = createAuthClient({ prismaClient: {} as PrismaClient });
    expect(auth.options.emailAndPassword?.requireEmailVerification).toBe(true);
    expect(emailOtpOptions(auth).sendVerificationOnSignUp).toBe(true);
  });

  it('drops the gate and the sign-up mail when verification is relaxed', () => {
    const auth = createAuthClient({ prismaClient: {} as PrismaClient, relaxEmailVerification: true });
    expect(auth.options.emailAndPassword?.requireEmailVerification).toBe(false);
    expect(emailOtpOptions(auth).sendVerificationOnSignUp).toBe(false);
  });

  it('keeps OTP sign-up disabled and rate-limited even when verification is relaxed', () => {
    const auth = createAuthClient({ prismaClient: {} as PrismaClient, relaxEmailVerification: true });
    expect(emailOtpOptions(auth).disableSignUp).toBe(true);
    expect(emailOtpOptions(auth).rateLimit).toEqual({ window: 60, max: 3 });
  });
});

describe('breach-check plugin', () => {
  it('screens passwords by default', () => {
    const auth = createAuthClient({ prismaClient: {} as PrismaClient });
    expect(hasPlugin(auth, 'have-i-been-pwned')).toBe(true);
  });

  it('removes the breach-check plugin when relaxBreachCheck is set', () => {
    const auth = createAuthClient({ prismaClient: {} as PrismaClient, relaxBreachCheck: true });
    expect(hasPlugin(auth, 'have-i-been-pwned')).toBe(false);
  });
});

describe('two-factor plugin', () => {
  it('labels new authenticator enrollments Hydra OS', () => {
    const auth = createAuthClient({ prismaClient: {} as PrismaClient });
    const plugins: BetterAuthPlugin[] = auth.options.plugins;
    const twoFactor = plugins.find((candidate) => candidate.id === 'two-factor');
    expect(twoFactor?.options).toMatchObject({ issuer: 'Hydra OS' });
  });
});

describe('OAuth token encryption', () => {
  it('encrypts OAuth tokens at rest as a backstop for customer SSO', () => {
    const auth = createAuthClient({ prismaClient: {} as PrismaClient });
    expect(auth.options.account?.encryptOAuthTokens).toBe(true);
  });

  it('drops idToken on account create and update, which encryptOAuthTokens never covers', async () => {
    const prismaClient = createPrismaClient({ connectionString: 'postgresql://test:test@127.0.0.1:5432/test' });
    Object.defineProperty(prismaClient, 'ssoProvider', { value: { findUnique: vi.fn().mockResolvedValue(null) } });
    const hooks = createAuthClient({ prismaClient }).options.databaseHooks?.account;
    const tokens = { accessToken: 'enc-access', refreshToken: 'enc-refresh', idToken: 'id.jwt.value' };
    const kept = { data: { accessToken: 'enc-access', refreshToken: 'enc-refresh', idToken: null } };

    const created = await hooks?.create?.before?.(
      {
        id: 'acc-1',
        createdAt: new Date(),
        updatedAt: new Date(),
        userId: 'user-1',
        accountId: 'idp-1',
        providerId: 'customer-sso',
        ...tokens,
      },
      null,
    );
    expect(created).toMatchObject(kept);
    expect(await hooks?.update?.before?.(tokens)).toMatchObject(kept);
  });
});

describe('verification hardening', () => {
  it('hashes verification identifiers at rest', () => {
    const auth = createAuthClient({ prismaClient: {} as PrismaClient });
    expect(auth.options.verification?.storeIdentifier).toBe('hashed');
  });

  it('hashes email OTP values at rest', () => {
    const auth = createAuthClient({ prismaClient: {} as PrismaClient });
    expect(emailOtpOptions(auth).storeOTP).toBe('hashed');
  });
});

describe('email OTP hardening', () => {
  it('disables OTP-driven sign-up so /sign-in/email-otp cannot mint an unscreened account', () => {
    const auth = createAuthClient({ prismaClient: {} as PrismaClient });
    expect(emailOtpOptions(auth).disableSignUp).toBe(true);
  });

  it('rate-limits the OTP endpoints', () => {
    const auth = createAuthClient({ prismaClient: {} as PrismaClient });
    expect(emailOtpOptions(auth).rateLimit).toEqual({ window: 60, max: 3 });
  });
});

describe('verify-first sign-up wiring', () => {
  const emailProbe = { isEmailDeliveryAvailable: () => true, sendSignUpCode: vi.fn(async () => {}) };

  it.each([
    { options: {}, required: true },
    { options: { relaxEmailVerification: true }, required: false },
    { options: { allowUnverifiedSignUp: true }, required: false },
    { options: { allowUnverifiedSignUp: false, relaxEmailVerification: false }, required: true },
  ])('requires verification is $required for $options', ({ options, required }) => {
    const auth = createAuthClient({ prismaClient: {} as PrismaClient, ...options });
    expect(auth.options.emailAndPassword?.requireEmailVerification).toBe(required);
    expect(emailOtpOptions(auth).sendVerificationOnSignUp).toBe(required);
  });

  it('mounts the sign-up endpoints only when the host supplies an email delivery probe', () => {
    expect(hasPlugin(createAuthClient({ prismaClient: {} as PrismaClient }), 'sign-up-verification')).toBe(false);
    expect(
      hasPlugin(createAuthClient({ prismaClient: {} as PrismaClient, ...emailProbe }), 'sign-up-verification'),
    ).toBe(true);
  });

  it('rate-limits the sign-up endpoints', () => {
    const auth = createAuthClient({ prismaClient: {} as PrismaClient, ...emailProbe });
    expect(auth.options.rateLimit?.customRules).toMatchObject({
      '/sign-up/request-code': { window: 60, max: 3 },
      '/sign-up/complete': { window: 60, max: 5 },
      '/sign-up/mode': { window: 60, max: 30 },
    });
  });
});

describe('signing secret', () => {
  it('uses the secret that the host passes', () => {
    const auth = createAuthClient({ prismaClient: {} as PrismaClient, secret: 'host-passed-secret-0123456789abcdef' });
    expect(auth.options.secret).toBe('host-passed-secret-0123456789abcdef');
  });

  it('leaves the secret to the environment when the host passes none', () => {
    const auth = createAuthClient({ prismaClient: {} as PrismaClient });
    expect(auth.options.secret).toBeUndefined();
  });
});
