// Proves that createAuthClient passes each callback of the host through wrapHostCallback one time, and none without it.
// Setup: a prisma client that connects to nothing; no request runs.
import { createPrismaClient } from '@repo/database';
import { describe, expect, it, vi } from 'vitest';
import { createAuthClient, type HostCallbackWrapper } from '../index';

const prismaClient = () => createPrismaClient({ connectionString: 'postgresql://test:test@127.0.0.1:5432/test' });

const hostCallbacks = () => ({
  sendResetPassword: vi.fn(async () => {}),
  sendVerificationOtp: vi.fn(async () => {}),
  sendExistingAccountNotice: vi.fn(async () => {}),
  isEmailDeliveryAvailable: vi.fn(() => true),
  sendSignUpCode: vi.fn(async () => {}),
  ssoProvisionUser: vi.fn(async () => {}),
  onSignIn: vi.fn(async () => {}),
  onPasswordResetRequested: vi.fn(async () => {}),
  onPasswordResetCompleted: vi.fn(async () => {}),
  onEmailRejected: vi.fn(async () => {}),
  isEmailPolicyExemptSsoProvider: vi.fn(async () => false),
  isSsoClaimRefused: vi.fn(async () => false),
});

describe('createAuthClient wrapHostCallback', () => {
  it('wraps each callback of the host one time', () => {
    const callbacks = hostCallbacks();
    const seen: unknown[] = [];
    const wrapHostCallback: HostCallbackWrapper = (callback) => {
      seen.push(callback);
      return callback;
    };

    createAuthClient({ prismaClient: prismaClient(), ...callbacks, wrapHostCallback });

    expect(seen).toHaveLength(Object.keys(callbacks).length);
    expect(new Set(seen)).toEqual(new Set(Object.values(callbacks)));
  });

  it('calls the wrapped form of the provisioning callback, not the bare one', async () => {
    const callbacks = hostCallbacks();
    const order: string[] = [];
    callbacks.ssoProvisionUser.mockImplementation(async () => {
      order.push('provision');
    });
    const wrapHostCallback: HostCallbackWrapper =
      (callback) =>
      (...args) => {
        order.push('wrapper');
        return callback(...args);
      };

    const auth = createAuthClient({ prismaClient: prismaClient(), ...callbacks, wrapHostCallback });
    const sso = (auth.options.plugins ?? []).find((plugin) => plugin.id === 'sso');
    const provisionUser = (sso as { options?: { provisionUser?: (data: unknown) => Promise<void> } }).options
      ?.provisionUser;
    await provisionUser?.({
      user: { id: 'user-1', email: 'new.user@example.com' },
      provider: { providerId: 'sso-org-1', organizationId: 'org-1', domain: 'example.com' },
      userInfo: {},
    });

    expect(order).toEqual(['wrapper', 'provision']);
  });

  it('uses the callbacks as they are without a wrapper', async () => {
    const callbacks = hostCallbacks();
    const auth = createAuthClient({ prismaClient: prismaClient(), ...callbacks });
    const sso = (auth.options.plugins ?? []).find((plugin) => plugin.id === 'sso');
    const provisionUser = (sso as { options?: { provisionUser?: (data: unknown) => Promise<void> } }).options
      ?.provisionUser;
    await provisionUser?.({
      user: { id: 'user-1', email: 'new.user@example.com' },
      provider: { providerId: 'sso-org-1', organizationId: 'org-1', domain: 'example.com' },
      userInfo: {},
    });

    expect(callbacks.ssoProvisionUser).toHaveBeenCalledTimes(1);
  });
});
