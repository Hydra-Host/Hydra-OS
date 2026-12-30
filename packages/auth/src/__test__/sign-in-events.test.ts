// Pins that a successful sign-in (and only a successful sign-in) reaches the host's onSignIn callback.
// Inspects the registered plugin on a DB-less createAuthClient; apps/api covers the EventLogService wiring.
import type { PrismaClient } from '@repo/database';
import { SSO_PROVISIONING_FAILED_CODE } from '@repo/sso';
import type { BetterAuthPlugin } from 'better-auth';
import { APIError } from 'better-auth/api';
import { describe, expect, it, vi } from 'vitest';

import { createAuthClient } from '../index';
import { isRefusedSsoProvisioning, SIGN_IN_COMPLETION_PATHS, type SignInEvent } from '../sign-in-events';

const PLUGIN_ID = 'sign-in-event-logging';

function signInPlugin(onSignIn?: (event: SignInEvent) => Promise<void>) {
  const auth = createAuthClient({ prismaClient: {} as PrismaClient, onSignIn });
  const plugins: BetterAuthPlugin[] = auth.options.plugins;
  return plugins.find((candidate) => candidate.id === PLUGIN_ID);
}

function afterHook(onSignIn: (event: SignInEvent) => Promise<void>) {
  const hook = signInPlugin(onSignIn)?.hooks?.after?.[0];
  if (!hook) throw new Error(`${PLUGIN_ID} has no after hook`);
  return hook;
}

describe('sso provisioning refusal and callback paths', () => {
  it('recognizes only the provisioning refusal as a refused sign-in', () => {
    const refused = new APIError('FORBIDDEN', { code: SSO_PROVISIONING_FAILED_CODE, message: 'refused' });
    const other = new APIError('FORBIDDEN', { code: 'OTHER', message: 'other' });

    expect(isRefusedSsoProvisioning(refused)).toBe(true);
    expect(isRefusedSsoProvisioning(other)).toBe(false);
    expect(isRefusedSsoProvisioning(undefined)).toBe(false);
  });

  it('tags the shared oidc callback path as an sso sign-in completion', () => {
    expect(SIGN_IN_COMPLETION_PATHS['/sso/callback']).toEqual({ mechanism: 'sso', twoFactorVerified: false });
  });
});

describe('sign-in event logging', () => {
  it('is registered only when onSignIn is supplied', () => {
    expect(signInPlugin(undefined)).toBeUndefined();
    expect(signInPlugin(vi.fn())).toBeDefined();
  });

  it('matches only the endpoints that can hand back a freshly authenticated session', () => {
    const { matcher } = afterHook(vi.fn());
    const matches = (path: string) => matcher({ path } as never);
    expect(matches('/sign-in/email')).toBe(true);
    expect(matches('/two-factor/verify-totp')).toBe(true);
    expect(matches('/two-factor/verify-otp')).toBe(true);
    expect(matches('/two-factor/verify-backup-code')).toBe(true);
    expect(matches('/sso/callback')).toBe(true);
    expect(matches('/sso/callback/:providerId')).toBe(false);
    expect(matches('/sign-in/sso')).toBe(false);
    expect(matches('/sign-up/email')).toBe(false);
    expect(matches('/sign-in/email-otp')).toBe(false);
  });

  it('calls onSignIn with the mechanism and resolved org for a plain password sign-in', async () => {
    const onSignIn = vi.fn().mockResolvedValue(undefined);
    const ctx = {
      path: '/sign-in/email',
      context: {
        newSession: {
          user: { id: 'user-1', email: 'person@example.com' },
          session: { token: 'tok', activeOrganizationId: 'org-1' },
        },
      },
    };

    await afterHook(onSignIn).handler(ctx as never);

    expect(onSignIn).toHaveBeenCalledWith({
      userId: 'user-1',
      email: 'person@example.com',
      mechanism: 'password',
      twoFactorVerified: false,
      organizationId: 'org-1',
      ssoProviderId: null,
    });
  });

  it.each(Object.entries(SIGN_IN_COMPLETION_PATHS))(
    'tags %s with its full catalog entry %o',
    async (path, expectedTags) => {
      const onSignIn = vi.fn().mockResolvedValue(undefined);
      const ctx = {
        path,
        context: {
          newSession: {
            user: { id: 'user-path', email: 'path@example.com' },
            session: { token: 'tok', activeOrganizationId: 'org-path', ssoProviderId: 'provider-path' },
          },
        },
      };

      await afterHook(onSignIn).handler(ctx as never);

      expect(onSignIn).toHaveBeenCalledWith(
        expect.objectContaining({
          mechanism: expectedTags.mechanism,
          twoFactorVerified: expectedTags.twoFactorVerified,
          ssoProviderId: expectedTags.mechanism === 'sso' ? 'provider-path' : null,
        }),
      );
    },
  );

  it('marks twoFactorVerified when the session came from a 2FA completion endpoint', async () => {
    const onSignIn = vi.fn().mockResolvedValue(undefined);
    const ctx = {
      path: '/two-factor/verify-totp',
      context: {
        newSession: {
          user: { id: 'user-2', email: 'other@example.com' },
          session: { token: 'tok' },
        },
      },
    };

    await afterHook(onSignIn).handler(ctx as never);

    expect(onSignIn).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-2', twoFactorVerified: true, organizationId: null }),
    );
  });

  it('never fires for a failed attempt or a pending 2FA challenge (newSession is null)', async () => {
    const onSignIn = vi.fn();
    const ctx = { path: '/sign-in/email', context: { newSession: null } };

    await afterHook(onSignIn).handler(ctx as never);

    expect(onSignIn).not.toHaveBeenCalled();
  });

  it('resolves organizationId to null for a user with no organization yet (realistic session shape)', async () => {
    const onSignIn = vi.fn().mockResolvedValue(undefined);
    const ctx = {
      path: '/sign-in/email',
      context: {
        newSession: {
          user: { id: 'user-3', email: 'third@example.com' },
          session: { activeOrganizationId: null },
        },
      },
    };

    await afterHook(onSignIn).handler(ctx as never);

    expect(onSignIn).toHaveBeenCalledWith(expect.objectContaining({ organizationId: null }));
  });

  describe('sso sign-in', () => {
    const ssoContext = (session: object, returned?: unknown) => ({
      path: '/sso/callback',
      context: { newSession: { user: { id: 'user-sso', email: 'sso@example.com' }, session }, returned },
    });

    it('fires once with the provider stamped on the session and no second factor', async () => {
      const onSignIn = vi.fn().mockResolvedValue(undefined);

      await afterHook(onSignIn).handler(
        ssoContext({ token: 'tok', activeOrganizationId: 'org-other', ssoProviderId: 'org-acme' }) as never,
      );

      expect(onSignIn).toHaveBeenCalledExactlyOnceWith({
        userId: 'user-sso',
        email: 'sso@example.com',
        mechanism: 'sso',
        twoFactorVerified: false,
        organizationId: 'org-other',
        ssoProviderId: 'org-acme',
      });
    });

    it('never reads the provider from the request', async () => {
      const onSignIn = vi.fn().mockResolvedValue(undefined);
      const ctx = {
        ...ssoContext({ token: 'tok', ssoProviderId: 'org-acme' }),
        params: { providerId: 'org-other' },
        query: { providerId: 'org-other' },
        body: { providerId: 'org-other' },
      };

      await afterHook(onSignIn).handler(ctx as never);

      expect(onSignIn).toHaveBeenCalledWith(expect.objectContaining({ ssoProviderId: 'org-acme' }));
    });

    it.each([
      ['no provider stamped', { token: 'tok' }],
      ['a null provider', { token: 'tok', ssoProviderId: null }],
      ['an empty provider', { token: 'tok', ssoProviderId: '' }],
    ])('does not fire for a session with %s', async (_name, session) => {
      const onSignIn = vi.fn();

      await afterHook(onSignIn).handler(ssoContext(session) as never);

      expect(onSignIn).not.toHaveBeenCalled();
    });

    it('does not fire when the callback produced no session', async () => {
      const onSignIn = vi.fn();

      await afterHook(onSignIn).handler({ path: '/sso/callback', context: { newSession: null } } as never);

      expect(onSignIn).not.toHaveBeenCalled();
    });

    it('does not fire when the provisioning of the user was refused', async () => {
      const onSignIn = vi.fn();
      const refused = new APIError('FORBIDDEN', { code: SSO_PROVISIONING_FAILED_CODE, message: 'refused' });

      await afterHook(onSignIn).handler(ssoContext({ token: 'tok', ssoProviderId: 'org-acme' }, refused) as never);

      expect(onSignIn).not.toHaveBeenCalled();
    });

    it('fires for the redirect that a successful callback returns', async () => {
      const onSignIn = vi.fn().mockResolvedValue(undefined);
      const redirect = new APIError('FOUND', {}, new Headers({ location: '/' }));

      await afterHook(onSignIn).handler(ssoContext({ token: 'tok', ssoProviderId: 'org-acme' }, redirect) as never);

      expect(onSignIn).toHaveBeenCalledTimes(1);
    });

    it('reports a password sign-in with no provider even when the session carries one', async () => {
      const onSignIn = vi.fn().mockResolvedValue(undefined);
      const ctx = {
        path: '/sign-in/email',
        context: {
          newSession: {
            user: { id: 'user-1', email: 'person@example.com' },
            session: { token: 'tok', ssoProviderId: 'org-acme' },
          },
        },
      };

      await afterHook(onSignIn).handler(ctx as never);

      expect(onSignIn).toHaveBeenCalledWith(expect.objectContaining({ mechanism: 'password', ssoProviderId: null }));
    });
  });
});
