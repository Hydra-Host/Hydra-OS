// Drives full SSO callbacks through createAuthClient on the fake database and pins what reaches onSignIn.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SignInEvent } from '../sign-in-events';
import { PROVIDER_ID, providerRow, signInViaSso, type Row } from './sso-fake-database';

const claims = {
  sub: 'idp-subject-1',
  email: 'ada@acme.test',
  email_verified: true,
  name: 'Ada Allowed',
  given_name: 'Ada Allowed',
};

const adaRow: Row = {
  id: 'user-ada',
  email: 'ada@acme.test',
  emailVerified: true,
  name: 'Ada Allowed',
  firstName: 'Ada',
  lastName: 'Allowed',
  createdAt: new Date('2026-01-01'),
  updatedAt: new Date('2026-01-01'),
};

const adaAccount: Row = { id: 'account-ada', userId: 'user-ada', providerId: PROVIDER_ID, accountId: 'idp-subject-1' };

const membership = (organizationId: string, isDefaultOrg: boolean): Row => ({
  id: `member-${organizationId}`,
  userId: 'user-ada',
  organizationId,
  isDefaultOrg,
  deletedAt: null,
});

const existingAda = { user: [adaRow], account: [adaAccount] };

const failingProvisionUser = async () => {
  throw new Error('provisioning failed');
};

describe('sso sign-in reaches onSignIn', () => {
  let onSignIn: ReturnType<typeof vi.fn<(event: SignInEvent) => Promise<void>>>;

  beforeEach(() => {
    onSignIn = vi.fn<(event: SignInEvent) => Promise<void>>().mockResolvedValue(undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('fires once with the sso mechanism, the provider and the user on the shared callback', async () => {
    const { callback } = await signInViaSso(claims, {
      seed: { ...existingAda, member: [membership('org-1', true)] },
      authOptions: { onSignIn },
    });

    expect(callback.status).toBe(302);
    expect(onSignIn).toHaveBeenCalledExactlyOnceWith({
      userId: 'user-ada',
      email: 'ada@acme.test',
      mechanism: 'sso',
      twoFactorVerified: false,
      organizationId: 'org-1',
      ssoProviderId: PROVIDER_ID,
    });
  });

  it('starts the session in another organization when the default of the user is another one', async () => {
    await signInViaSso(claims, {
      seed: { ...existingAda, member: [membership('org-1', false), membership('org-default', true)] },
      authOptions: { onSignIn },
    });

    expect(onSignIn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ organizationId: 'org-default', ssoProviderId: PROVIDER_ID }),
    );
  });

  it('reports no session organization for a user who joins through this sign-in', async () => {
    await signInViaSso(claims, { authOptions: { onSignIn } });

    expect(onSignIn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ organizationId: null, ssoProviderId: PROVIDER_ID }),
    );
  });

  it('does not fire when the provisioning of a strict provider refuses the sign-in', async () => {
    const { callback } = await signInViaSso(claims, {
      seed: { ssoProvider: [providerRow({ strict: true })] },
      ssoProvisionUser: failingProvisionUser,
      authOptions: { onSignIn },
    });

    expect(callback.status).toBe(403);
    expect(onSignIn).not.toHaveBeenCalled();
  });

  it('fires when the provisioning of a provider that is not strict fails and the session stays', async () => {
    const { callback } = await signInViaSso(claims, {
      seed: { ssoProvider: [providerRow({ strict: false })] },
      ssoProvisionUser: failingProvisionUser,
      authOptions: { onSignIn },
    });

    expect(callback.status).toBe(302);
    expect(onSignIn).toHaveBeenCalledExactlyOnceWith({
      userId: expect.any(String),
      email: 'ada@acme.test',
      mechanism: 'sso',
      twoFactorVerified: false,
      organizationId: null,
      ssoProviderId: PROVIDER_ID,
    });
  });

  it('does not fire when the callback is refused before a session exists', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const { callback, tables } = await signInViaSso(
      { sub: 'idp-subject-2', name: 'No Email Claim' },
      { authOptions: { onSignIn } },
    );

    expect(callback.headers.get('location')).toContain('error_description=missing_user_info');
    expect(tables['session']).toHaveLength(0);
    expect(onSignIn).not.toHaveBeenCalled();
  });
});
