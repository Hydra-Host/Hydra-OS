// Pins that the hub auth instance forces revokeOtherSessions on /change-password, whatever the body says.
// Inspects the registered plugin on a DB-less createAuthClient; the int spec in apps/api covers the HTTP path.
import type { PrismaClient } from '@repo/database';
import type { BetterAuthPlugin } from 'better-auth';
import { describe, expect, it } from 'vitest';

import { createAuthClient } from '../index';

const PLUGIN_ID = 'revoke-sessions-on-password-change';

function revocationPlugin(options: Partial<Parameters<typeof createAuthClient>[0]> = {}) {
  const auth = createAuthClient({ prismaClient: {} as PrismaClient, ...options });
  const plugins: BetterAuthPlugin[] = auth.options.plugins;
  return plugins.find((candidate) => candidate.id === PLUGIN_ID);
}

function beforeHook() {
  const hook = revocationPlugin()?.hooks?.before?.[0];
  if (!hook) throw new Error(`${PLUGIN_ID} has no before hook`);
  return hook;
}

describe('password change session revocation', () => {
  it('is registered by default and when every local-dev relaxation is on', () => {
    expect(revocationPlugin()).toBeDefined();
    expect(
      revocationPlugin({ relaxBreachCheck: true, relaxEmailVerification: true, relaxRateLimit: true }),
    ).toBeDefined();
  });

  it('matches only the change-password route', () => {
    const { matcher } = beforeHook();
    const matches = (path: string) => matcher({ path } as never);
    expect(matches('/change-password')).toBe(true);
    expect(matches('/reset-password')).toBe(false);
    expect(matches('/revoke-other-sessions')).toBe(false);
    expect(matches('/sign-in/email')).toBe(false);
  });

  it('overrides an explicit revokeOtherSessions false and keeps the passwords', async () => {
    const body = { currentPassword: 'old-password-123', newPassword: 'new-password-456', revokeOtherSessions: false };
    const result = await beforeHook().handler({ path: '/change-password', body, context: {} } as never);
    expect(result).toEqual({
      context: {
        body: { currentPassword: 'old-password-123', newPassword: 'new-password-456', revokeOtherSessions: true },
      },
    });
  });
});
