import { Logger } from '@nestjs/common';
import { RequestSource } from '@repo/database';
import { describe, expect, it, vi } from 'vitest';
import { buildOnSignIn } from '../auth-client.module';

function build() {
  const eventLog = { recordBestEffort: vi.fn().mockResolvedValue(undefined) };
  const contextService = {
    requestFields: vi.fn().mockReturnValue({
      method: 'POST',
      path: '/api/v1/auth/sign-in/email',
      ipAddress: '203.0.113.9',
      userAgent: 'vitest',
    }),
    requestId: 'req-1',
  };
  const ssoProviders = {
    findStrictByBreakGlassUser: vi.fn().mockResolvedValue([]),
    findOrganizationIdOfProvider: vi.fn().mockResolvedValue(null),
  };
  return {
    eventLog,
    contextService,
    ssoProviders,
    onSignIn: buildOnSignIn(eventLog as never, contextService as never, ssoProviders),
  };
}

const BREAK_GLASS_PROVIDER = { providerId: 'org-acme', organizationId: 'org-acme-id' };

const breakGlassSignIn = (organizationId: string | null) => ({
  userId: 'user-9',
  email: 'break-glass@example.com',
  mechanism: 'password' as const,
  twoFactorVerified: true,
  organizationId,
  ssoProviderId: null,
});

const breakGlassRow = {
  organizationId: 'org-acme-id',
  tier: 'EVIDENCE',
  durability: 'BEST_EFFORT',
  resource: 'sso-provider',
  action: 'break-glass-signed-in',
  actionKey: 'sso-provider.break-glass-signed-in',
  actorType: RequestSource.UI,
  actorId: 'user-9',
  actorLabel: 'break-glass@example.com',
  targetId: 'org-acme',
  targetLabel: 'break-glass@example.com',
  outcome: 'SUCCEEDED',
  metadata: { mechanism: 'password', twoFactorVerified: true },
};

describe('buildOnSignIn', () => {
  it('writes a durable EVIDENCE/BEST_EFFORT session.signed-in event tagged with the mechanism', async () => {
    const { eventLog, onSignIn } = build();

    await onSignIn({
      userId: 'user-1',
      email: 'person@example.com',
      mechanism: 'password',
      twoFactorVerified: false,
      organizationId: 'org-1',
      ssoProviderId: null,
    });

    expect(eventLog.recordBestEffort).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-1',
        tier: 'EVIDENCE',
        durability: 'BEST_EFFORT',
        resource: 'session',
        action: 'signed-in',
        actionKey: 'session.signed-in',
        actorType: RequestSource.UI,
        actorId: 'user-1',
        actorLabel: 'person@example.com',
        apiKeyId: null,
        apiKeyLabel: null,
        method: 'POST',
        path: '/api/v1/auth/sign-in/email',
        ipAddress: '203.0.113.9',
        userAgent: 'vitest',
        targetId: 'user-1',
        targetLabel: 'person@example.com',
        outcome: 'SUCCEEDED',
        requestId: 'req-1',
        metadata: { mechanism: 'password', twoFactorVerified: false },
      }),
    );
  });

  it('tags a 2FA-completed sign-in distinctly from a plain password sign-in', async () => {
    const { eventLog, onSignIn } = build();

    await onSignIn({
      userId: 'user-2',
      email: 'two-factor@example.com',
      mechanism: 'password',
      twoFactorVerified: true,
      organizationId: 'org-1',
      ssoProviderId: null,
    });

    expect(eventLog.recordBestEffort).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: { mechanism: 'password', twoFactorVerified: true } }),
    );
  });

  it('skips logging when the user has no organization yet', async () => {
    const { eventLog, onSignIn } = build();

    await onSignIn({
      userId: 'user-3',
      email: 'brand-new@example.com',
      mechanism: 'password',
      twoFactorVerified: false,
      organizationId: null,
      ssoProviderId: null,
    });

    expect(eventLog.recordBestEffort).not.toHaveBeenCalled();
  });

  it('writes one break-glass row in the organization of the strict provider', async () => {
    const { eventLog, ssoProviders, onSignIn } = build();
    ssoProviders.findStrictByBreakGlassUser.mockResolvedValue([BREAK_GLASS_PROVIDER]);

    await onSignIn(breakGlassSignIn('org-acme-id'));

    expect(ssoProviders.findStrictByBreakGlassUser).toHaveBeenCalledExactlyOnceWith('user-9');
    expect(eventLog.recordBestEffort).toHaveBeenCalledTimes(2);
    expect(eventLog.recordBestEffort).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ actionKey: 'session.signed-in' }),
    );
    expect(eventLog.recordBestEffort).toHaveBeenNthCalledWith(2, expect.objectContaining(breakGlassRow));
  });

  it('writes the break-glass row when the session starts in another organization', async () => {
    const { eventLog, ssoProviders, onSignIn } = build();
    ssoProviders.findStrictByBreakGlassUser.mockResolvedValue([BREAK_GLASS_PROVIDER]);

    await onSignIn(breakGlassSignIn('org-other'));

    expect(eventLog.recordBestEffort).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ actionKey: 'session.signed-in', organizationId: 'org-other' }),
    );
    expect(eventLog.recordBestEffort).toHaveBeenNthCalledWith(2, expect.objectContaining(breakGlassRow));
  });

  it('writes the break-glass row for a user with no active organization', async () => {
    const { eventLog, ssoProviders, onSignIn } = build();
    ssoProviders.findStrictByBreakGlassUser.mockResolvedValue([BREAK_GLASS_PROVIDER]);

    await onSignIn(breakGlassSignIn(null));

    expect(eventLog.recordBestEffort).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(breakGlassRow));
  });

  it('writes one break-glass row and one warning for each strict provider that names the user', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { eventLog, ssoProviders, onSignIn } = build();
    const second = { providerId: 'org-globex', organizationId: 'org-globex-id' };
    ssoProviders.findStrictByBreakGlassUser.mockResolvedValue([BREAK_GLASS_PROVIDER, second]);

    await onSignIn(breakGlassSignIn('org-acme-id'));

    expect(eventLog.recordBestEffort).toHaveBeenCalledTimes(3);
    expect(eventLog.recordBestEffort).toHaveBeenNthCalledWith(2, expect.objectContaining(breakGlassRow));
    expect(eventLog.recordBestEffort).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ ...breakGlassRow, organizationId: 'org-globex-id', targetId: 'org-globex' }),
    );
    expect(warn.mock.calls).toEqual([
      ['Break-glass sign-in user=user-9 provider=org-acme org=org-acme-id requestId=req-1'],
      ['Break-glass sign-in user=user-9 provider=org-globex org=org-globex-id requestId=req-1'],
    ]);
    warn.mockRestore();
  });

  it('writes no break-glass row for another user', async () => {
    const { eventLog, onSignIn } = build();

    await onSignIn(breakGlassSignIn('org-acme-id'));

    expect(eventLog.recordBestEffort).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ actionKey: 'session.signed-in' }),
    );
  });

  it('does not fail the sign-in when the break-glass read fails', async () => {
    const { eventLog, ssoProviders, onSignIn } = build();
    ssoProviders.findStrictByBreakGlassUser.mockRejectedValue(new Error('connection lost'));

    await expect(onSignIn(breakGlassSignIn('org-acme-id'))).resolves.toBeUndefined();

    expect(eventLog.recordBestEffort).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ actionKey: 'session.signed-in' }),
    );
  });

  it('names the user in the error line when the break-glass read fails', async () => {
    const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { ssoProviders, onSignIn } = build();
    ssoProviders.findStrictByBreakGlassUser.mockRejectedValue(new Error('connection lost'));

    await onSignIn(breakGlassSignIn('org-acme-id'));

    expect(error).toHaveBeenCalledExactlyOnceWith(
      'Failed to record a break-glass sign-in user=user-9 requestId=req-1: connection lost',
    );
    error.mockRestore();
  });

  describe('sso sign-in', () => {
    const ssoSignIn = (organizationId: string | null) => ({
      userId: 'user-sso',
      email: 'sso@example.com',
      mechanism: 'sso' as const,
      twoFactorVerified: false,
      organizationId,
      ssoProviderId: 'org-acme',
    });

    it('writes one signed-in row for the sso user in the organization of the provider', async () => {
      const { eventLog, ssoProviders, onSignIn } = build();
      ssoProviders.findOrganizationIdOfProvider.mockResolvedValue('org-acme-id');

      await onSignIn(ssoSignIn('org-acme-id'));

      expect(ssoProviders.findOrganizationIdOfProvider).toHaveBeenCalledExactlyOnceWith('org-acme');
      expect(eventLog.recordBestEffort).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          organizationId: 'org-acme-id',
          tier: 'EVIDENCE',
          durability: 'BEST_EFFORT',
          resource: 'session',
          action: 'signed-in',
          actionKey: 'session.signed-in',
          actorType: RequestSource.UI,
          actorId: 'user-sso',
          actorLabel: 'sso@example.com',
          targetId: 'user-sso',
          targetLabel: 'sso@example.com',
          outcome: 'SUCCEEDED',
          metadata: { mechanism: 'sso', twoFactorVerified: false, ssoProviderId: 'org-acme' },
        }),
      );
    });

    it('writes the row in the organization of the provider when the session started in another organization', async () => {
      const { eventLog, ssoProviders, onSignIn } = build();
      ssoProviders.findOrganizationIdOfProvider.mockResolvedValue('org-acme-id');

      await onSignIn(ssoSignIn('org-other'));

      expect(eventLog.recordBestEffort).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ organizationId: 'org-acme-id', actionKey: 'session.signed-in' }),
      );
    });

    it('writes the row for a user whose session started in no organization', async () => {
      const { eventLog, ssoProviders, onSignIn } = build();
      ssoProviders.findOrganizationIdOfProvider.mockResolvedValue('org-acme-id');

      await onSignIn(ssoSignIn(null));

      expect(eventLog.recordBestEffort).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ organizationId: 'org-acme-id' }),
      );
    });

    it('falls back to the organization of the session when the provider has none', async () => {
      const { eventLog, onSignIn } = build();

      await onSignIn(ssoSignIn('org-other'));

      expect(eventLog.recordBestEffort).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ organizationId: 'org-other' }),
      );
    });

    it('falls back to the organization of the session when the provider read fails', async () => {
      const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const { eventLog, ssoProviders, onSignIn } = build();
      ssoProviders.findOrganizationIdOfProvider.mockRejectedValue(new Error('connection lost'));

      await expect(onSignIn(ssoSignIn('org-other'))).resolves.toBeUndefined();

      expect(eventLog.recordBestEffort).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ organizationId: 'org-other' }),
      );
      expect(error).toHaveBeenCalledExactlyOnceWith(
        'Failed to read the organization of sso provider=org-acme user=user-sso requestId=req-1: connection lost',
      );
      error.mockRestore();
    });

    it('writes no row when neither the provider nor the session has an organization', async () => {
      const { eventLog, onSignIn } = build();

      await onSignIn(ssoSignIn(null));

      expect(eventLog.recordBestEffort).not.toHaveBeenCalled();
    });

    it('writes no break-glass row for an sso sign-in of the break-glass user', async () => {
      const { eventLog, ssoProviders, onSignIn } = build();
      ssoProviders.findOrganizationIdOfProvider.mockResolvedValue('org-acme-id');
      ssoProviders.findStrictByBreakGlassUser.mockResolvedValue([BREAK_GLASS_PROVIDER]);

      await onSignIn({ ...ssoSignIn('org-acme-id'), userId: 'user-9' });

      expect(ssoProviders.findStrictByBreakGlassUser).not.toHaveBeenCalled();
      expect(eventLog.recordBestEffort).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ actionKey: 'session.signed-in' }),
      );
    });
  });
});
