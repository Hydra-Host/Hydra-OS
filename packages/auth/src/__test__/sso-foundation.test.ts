import { createPrismaClient } from '@repo/database';
import type { BetterAuthOptions } from 'better-auth';
import { APIError } from 'better-auth/api';
import { describe, expect, it, vi } from 'vitest';
import { createAuthClient } from '../index';

const buildAuth = (findUnique: ReturnType<typeof vi.fn>) => {
  const prismaClient = createPrismaClient({ connectionString: 'postgresql://test:test@127.0.0.1:5432/test' });
  Object.defineProperty(prismaClient, 'user', { value: { findUnique } });
  Object.defineProperty(prismaClient, 'member', { value: { findMany: vi.fn().mockResolvedValue([]) } });
  return createAuthClient({ prismaClient });
};

const sessionFixture = {
  id: 'session-1',
  userId: 'user-1',
  token: 'token-1',
  expiresAt: new Date(Date.now() + 60_000),
  createdAt: new Date(),
  updatedAt: new Date(),
};

describe('sso foundation', () => {
  it('registers the sso server plugin', () => {
    const auth = buildAuth(vi.fn());
    const pluginIds = (auth.options.plugins ?? []).map((plugin) => plugin.id);
    expect(pluginIds).toContain('sso');
  });

  it('disables better-auth organization provisioning while leaving implicit sign-up to the account gate', () => {
    const auth = buildAuth(vi.fn());
    const ssoPlugin = (auth.options.plugins ?? []).find((plugin) => plugin.id === 'sso');
    expect(ssoPlugin).toMatchObject({
      options: {
        organizationProvisioning: { disabled: true },
        disableImplicitSignUp: false,
      },
    });
  });

  it('trusts the idp email_verified claim and re-provisions on every login', () => {
    const auth = buildAuth(vi.fn());
    const ssoPlugin = (auth.options.plugins ?? []).find((plugin) => plugin.id === 'sso');
    expect(ssoPlugin).toMatchObject({
      options: {
        trustEmailVerified: true,
        provisionUserOnEveryLogin: true,
      },
    });
  });

  it('lifts the per-user providers limit so one operator can configure sso for many organizations', () => {
    const auth = buildAuth(vi.fn());
    const ssoPlugin = (auth.options.plugins ?? []).find((plugin) => plugin.id === 'sso');
    expect(ssoPlugin).toMatchObject({ options: { providersLimit: Number.MAX_SAFE_INTEGER } });
  });

  it('does not disable local email verification for account linking (pre-registration takeover defense)', () => {
    const account: BetterAuthOptions['account'] = buildAuth(vi.fn()).options.account;
    expect(account?.accountLinking?.requireLocalEmailVerified).not.toBe(false);
  });

  it('rate limits /sign-in/sso to 5 requests per 60 seconds', () => {
    const auth = buildAuth(vi.fn());
    expect(auth.options.rateLimit?.customRules?.['/sign-in/sso']).toEqual({ window: 60, max: 5 });
  });

  describe('session.create.before ban gate', () => {
    it('rejects session creation for a banned user', async () => {
      const findUnique = vi.fn().mockResolvedValue({ banned: true, banExpires: null });
      const auth = buildAuth(findUnique);
      const before = auth.options.databaseHooks?.session?.create?.before;
      expect(before).toBeDefined();
      await expect(before?.(sessionFixture, null)).rejects.toBeInstanceOf(APIError);
      await expect(before?.(sessionFixture, null)).rejects.toMatchObject({ status: 'FORBIDDEN' });
      expect(findUnique).toHaveBeenCalledWith({
        where: { id: sessionFixture.userId },
        select: { banned: true, banExpires: true },
      });
    });

    it('allows session creation for a non-banned user', async () => {
      const findUnique = vi.fn().mockResolvedValue({ banned: false, banExpires: null });
      const auth = buildAuth(findUnique);
      const before = auth.options.databaseHooks?.session?.create?.before;
      expect(before).toBeDefined();
      await expect(before?.(sessionFixture, null)).resolves.toEqual({
        data: { ...sessionFixture, activeOrganizationId: null, ssoProviderId: null, staffHost: false },
      });
    });
  });
});
