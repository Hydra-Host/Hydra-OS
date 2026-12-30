import { sso } from '@better-auth/sso';
import type { SsoProvider } from '@repo/database';
import { createPrismaClient } from '@repo/database';
import { rejectSsoRequiredPasswordAuth } from '@repo/sso';
import { betterAuth, type BetterAuthOptions, type BetterAuthPlugin } from 'better-auth';
import { describe, expect, it, vi } from 'vitest';
import { createAuthClient, isMainAppOwnerCapableRole } from '../index';
import { MAIN_APP_PERMISSIONS } from '../rbac/main-app-permissions';

const providerFixture = (): SsoProvider => ({
  id: 'sso-1',
  issuer: 'https://idp.example.com',
  domain: 'example.com',
  oidcConfig: null,
  samlConfig: null,
  providerId: 'org-1',
  userId: null,
  organizationId: 'org-1',
  enabled: true,
  required: true,
  exactDomain: false,
  defaultRoleId: null,
  domainVerificationToken: 'token-1',
  domainVerifiedAt: new Date(),
  domainSupersededAt: null,
  rolesClaimName: null,
  strict: false,
  breakGlassUserId: null,
  demoteOnMissingClaim: false,
  sessionsValidFrom: new Date(),
  lastRoleSyncVerifiedAt: null,
  lastRoleSyncClaimValue: null,
  lastRoleSyncResolvedRoleId: null,
  createdAt: new Date(),
  updatedAt: new Date(),
});

const buildPrisma = ({
  providers = [],
  user = null,
  member = null,
}: {
  providers?: SsoProvider[];
  user?: { id: string } | null;
  member?: {
    deletedAt: Date | null;
    assignedRole: { rolePermissions: { permission: { resource: string; action: string } }[] };
  } | null;
} = {}) => {
  const prismaClient = createPrismaClient({ connectionString: 'postgresql://test:test@127.0.0.1:5432/test' });
  Object.defineProperty(prismaClient, 'ssoProvider', { value: { findMany: vi.fn().mockResolvedValue(providers) } });
  Object.defineProperty(prismaClient, 'user', { value: { findUnique: vi.fn().mockResolvedValue(user) } });
  Object.defineProperty(prismaClient, 'member', {
    value: {
      findMany: vi
        .fn()
        .mockResolvedValue(member && member.deletedAt === null ? [{ assignedRole: member.assignedRole }] : []),
    },
  });
  return prismaClient;
};

const installedAuth = () => createAuthClient({ prismaClient: buildPrisma() });

const twoFactorChallenges = async (auth: ReturnType<typeof installedAuth>, path: string): Promise<boolean> => {
  const options: BetterAuthOptions = auth.options;
  const context = await betterAuth(options).$context;
  const plugins: BetterAuthPlugin[] = auth.options.plugins;
  return plugins
    .flatMap((plugin) => (plugin.id === 'two-factor' ? (plugin.hooks?.after ?? []) : []))
    .some((hook) => hook.matcher({ path, context }));
};

describe('two-factor challenge scope on the installed better-auth', () => {
  it('registers the two-factor plugin', () => {
    const auth = installedAuth();
    expect((auth.options.plugins ?? []).map((plugin) => plugin.id)).toContain('two-factor');
  });

  it('challenges credential password sign-in', async () => {
    await expect(twoFactorChallenges(installedAuth(), '/sign-in/email')).resolves.toBe(true);
  });

  it('does not challenge any sso plugin endpoint', async () => {
    const auth = installedAuth();
    const ssoPaths = Object.values(sso().endpoints).map((endpoint) => endpoint.path);
    expect(ssoPaths).toContain('/sign-in/sso');
    expect(ssoPaths).toContain('/sso/callback/:providerId');
    for (const path of ssoPaths) {
      await expect(twoFactorChallenges(auth, path)).resolves.toBe(false);
    }
  });

  it('still challenges break-glass owner password sign-in under required mode', async () => {
    const prismaClient = buildPrisma({
      providers: [providerFixture()],
      user: { id: 'user-1' },
      member: {
        deletedAt: null,
        assignedRole: {
          rolePermissions: MAIN_APP_PERMISSIONS.map(({ resource, action }) => ({ permission: { resource, action } })),
        },
      },
    });
    await expect(
      rejectSsoRequiredPasswordAuth(prismaClient, { email: 'owner@example.com' }, isMainAppOwnerCapableRole),
    ).resolves.toBeUndefined();
    await expect(twoFactorChallenges(installedAuth(), '/sign-in/email')).resolves.toBe(true);
  });
});
