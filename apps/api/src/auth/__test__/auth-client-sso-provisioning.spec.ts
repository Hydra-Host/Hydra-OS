import { PrismaPg } from '@prisma/adapter-pg';
import { isRecord } from '@repo/utils';
import { PrismaClient } from 'src/prisma/prisma.client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildAuthClient } from '../auth-client.module';

const buildClient = () => {
  const provision = vi.fn(async () => {});
  const prismaClient = new PrismaClient({
    adapter: new PrismaPg({ connectionString: 'postgresql://test:test@127.0.0.1:5432/test' }),
  });
  const eventLogService = { recordBestEffort: vi.fn(async () => {}) };
  const contextService = { requestFields: vi.fn(() => ({})), requestId: null };
  const authClient = buildAuthClient(
    prismaClient,
    { canDeliver: () => true },
    { enqueue: vi.fn(async () => {}) },
    null,
    { provision },
    eventLogService as never,
    contextService as never,
    { findStrictByBreakGlassUser: vi.fn(async () => []) },
  );
  return { authClient, provision };
};

const hasProvisionUser = (value: unknown): value is { options: { provisionUser: (data: unknown) => Promise<void> } } =>
  isRecord(value) && isRecord(value.options) && typeof value.options.provisionUser === 'function';

const findSsoProvisionUser = (authClient: ReturnType<typeof buildClient>['authClient']) => {
  const ssoPlugin = (authClient.options.plugins ?? []).find((plugin) => plugin.id === 'sso');
  return hasProvisionUser(ssoPlugin) ? ssoPlugin.options.provisionUser : undefined;
};

describe('buildAuthClient sso provisioning wiring', () => {
  beforeEach(() => {
    vi.stubEnv('BETTER_AUTH_SECRET', 'test-better-auth-secret-at-least-32-chars-long');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('routes the sso plugin provisionUser callback to SsoProvisioningService.provision', async () => {
    const { authClient, provision } = buildClient();
    const provisionUser = findSsoProvisionUser(authClient);
    expect(provisionUser).toBeTypeOf('function');
    await provisionUser?.({
      user: { id: 'user-1', email: 'new.user@example.com' },
      provider: { providerId: 'sso-org-1', organizationId: 'org-1', domain: 'example.com' },
      userInfo: { roles: ['Admin'] },
    });
    expect(provision).toHaveBeenCalledTimes(1);
    expect(provision).toHaveBeenCalledWith({
      userId: 'user-1',
      email: 'new.user@example.com',
      providerId: 'sso-org-1',
      organizationId: 'org-1',
      domain: 'example.com',
      claims: { roles: ['Admin'] },
    });
  });

  it('does not provision when the provider has no organization', async () => {
    const { authClient, provision } = buildClient();
    const provisionUser = findSsoProvisionUser(authClient);
    await provisionUser?.({
      user: { id: 'user-1', email: 'new.user@example.com' },
      provider: { providerId: 'shared-provider', organizationId: null, domain: 'example.com' },
      userInfo: {},
    });
    expect(provision).not.toHaveBeenCalled();
  });
});
