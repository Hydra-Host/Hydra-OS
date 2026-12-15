import { OrganizationMembershipRole } from '@repo/database';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PrismaClient } from '../../../prisma/prisma.client';
import { hashApiKey } from '../api-key-hash';
import { sandboxAccounts, seedSandbox } from '../seed-sandbox';

const ROLE_IDS: Record<string, string> = { owner: 'role-owner', member: 'role-member' };
const OPERATOR_ORG_ID = '11111111-1111-1111-1111-111111111111';

function makeApp(
  options: { existingCredential?: boolean; existingApiKey?: string; existingGrant?: boolean | null } = {},
) {
  const prisma = {
    organization: { upsert: vi.fn().mockResolvedValue({}) },
    organizationMemberRole: {
      findMany: vi.fn(({ where }: { where: { slug: string } }) => Promise.resolve([{ id: ROLE_IDS[where.slug] }])),
    },
    user: {
      upsert: vi.fn(({ where }: { where: { email: string }; create: { emailVerified: boolean } }) =>
        Promise.resolve({ id: `user-${where.email}` }),
      ),
    },
    account: {
      findFirst: vi.fn().mockResolvedValue(options.existingCredential ? { id: 'account-1' } : null),
      create: vi.fn().mockResolvedValue({}),
      update: vi.fn().mockResolvedValue({}),
    },
    member: { upsert: vi.fn().mockResolvedValue({}) },
    apiKey: {
      findFirst: vi
        .fn()
        .mockResolvedValue(
          options.existingApiKey
            ? { id: 'key-1', key: options.existingApiKey, operatorScopeGranted: options.existingGrant ?? null }
            : null,
        ),
      create: vi.fn().mockResolvedValue({}),
      update: vi.fn().mockResolvedValue({}),
    },
  };
  const get = vi.fn((token) => {
    if (token === PrismaClient) return prisma;
    throw new Error(`Unexpected token ${String(token)}`);
  });
  return { app: { get } as never, prisma };
}

const sandboxEnv = {
  BROKKR_SANDBOX: 'true',
  SEED_PASSWORD: 'correct-horse-battery-staple',
  ADMIN_HYDRAOS_API_KEY: 'brk_sandbox_operator_key',
  HYDRAOS_OPERATOR_ORG_ID: OPERATOR_ORG_ID,
};

describe('seedSandbox', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does nothing outside sandbox mode', async () => {
    const { app, prisma } = makeApp();

    await seedSandbox(app, { BROKKR_SANDBOX: 'false' });

    expect(prisma.organization.upsert).not.toHaveBeenCalled();
  });

  it('refuses a sandbox without a seed password or an operator API key', async () => {
    const { app } = makeApp();

    await expect(seedSandbox(app, { BROKKR_SANDBOX: 'true', ADMIN_HYDRAOS_API_KEY: 'k' })).rejects.toThrow(
      /SEED_PASSWORD/,
    );
    await expect(seedSandbox(app, { BROKKR_SANDBOX: 'true', SEED_PASSWORD: 'p' })).rejects.toThrow(
      /ADMIN_HYDRAOS_API_KEY/,
    );
  });

  it('seeds the operator org from HYDRAOS_OPERATOR_ORG_ID with an owner and a member', async () => {
    const { app, prisma } = makeApp();

    await seedSandbox(app, sandboxEnv);

    const orgIds = prisma.organization.upsert.mock.calls.map(([call]) => call.where.id);
    expect(orgIds).toContain(OPERATOR_ORG_ID);
    const operatorMembers = prisma.member.upsert.mock.calls
      .map(([call]) => call.create)
      .filter((create) => create.organizationId === OPERATOR_ORG_ID);
    expect(operatorMembers).toEqual([
      expect.objectContaining({ userId: 'user-admin@brokkr.local', role: OrganizationMembershipRole.Owner }),
      expect.objectContaining({ userId: 'user-member@brokkr.local', role: OrganizationMembershipRole.Member }),
    ]);
  });

  it('creates one verified user per account with a hashed credential, never the plain password', async () => {
    const { app, prisma } = makeApp();

    await seedSandbox(app, sandboxEnv);

    expect(prisma.user.upsert).toHaveBeenCalledTimes(sandboxAccounts('x').length);
    for (const [call] of prisma.user.upsert.mock.calls) {
      expect(call.create.emailVerified).toBe(true);
    }
    expect(prisma.account.create).toHaveBeenCalledTimes(sandboxAccounts('x').length);
    const hashes = prisma.account.create.mock.calls.map(([call]) => call.data.password);
    for (const hash of hashes) {
      expect(hash).not.toBe(sandboxEnv.SEED_PASSWORD);
      expect(hash).toMatch(/^\$2[aby]\$/);
    }
    expect(new Set(hashes).size).toBe(hashes.length);
  });

  it('rotates an existing credential with a new hash instead of creating a second one', async () => {
    const { app, prisma } = makeApp({ existingCredential: true });

    await seedSandbox(app, sandboxEnv);

    expect(prisma.account.create).not.toHaveBeenCalled();
    expect(prisma.account.update).toHaveBeenCalledTimes(sandboxAccounts('x').length);
    for (const [call] of prisma.account.update.mock.calls) {
      expect(call.data.password).toMatch(/^\$2[aby]\$/);
    }
  });

  it('stores the operator API key hashed, on the operator owner, by name', async () => {
    const { app, prisma } = makeApp();

    await seedSandbox(app, sandboxEnv);

    expect(prisma.apiKey.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        key: hashApiKey(sandboxEnv.ADMIN_HYDRAOS_API_KEY),
        start: 'brk_sa',
        prefix: 'brk_',
        userId: 'user-admin@brokkr.local',
        organizationId: OPERATOR_ORG_ID,
        rateLimitEnabled: false,
        operatorScopeGranted: true,
      }),
    });
    expect(hashApiKey('x')).not.toContain('=');

    const same = makeApp({ existingApiKey: hashApiKey(sandboxEnv.ADMIN_HYDRAOS_API_KEY), existingGrant: true });
    await seedSandbox(same.app, sandboxEnv);
    expect(same.prisma.apiKey.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { name: 'sandbox operator lifecycle (admin-api)', organizationId: OPERATOR_ORG_ID },
      }),
    );
    expect(same.prisma.apiKey.create).not.toHaveBeenCalled();
    expect(same.prisma.apiKey.update).not.toHaveBeenCalled();
  });

  it('rotates the operator API key in place so the old key stops working', async () => {
    const { app, prisma } = makeApp({ existingApiKey: hashApiKey('brk_old_key') });

    await seedSandbox(app, sandboxEnv);

    expect(prisma.apiKey.create).not.toHaveBeenCalled();
    expect(prisma.apiKey.update).toHaveBeenCalledWith({
      where: { id: 'key-1' },
      data: expect.objectContaining({ key: hashApiKey(sandboxEnv.ADMIN_HYDRAOS_API_KEY), start: 'brk_sa' }),
    });
  });

  it.each([null, false])('grants operator scope to an existing operator API key with the grant %s', async (grant) => {
    const { app, prisma } = makeApp({
      existingApiKey: hashApiKey(sandboxEnv.ADMIN_HYDRAOS_API_KEY),
      existingGrant: grant,
    });

    await seedSandbox(app, sandboxEnv);

    expect(prisma.apiKey.create).not.toHaveBeenCalled();
    expect(prisma.apiKey.update).toHaveBeenCalledWith({
      where: { id: 'key-1' },
      data: expect.objectContaining({ operatorScopeGranted: true }),
    });
  });
});
