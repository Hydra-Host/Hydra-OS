// proves buildApiKeyIdentityContext refuses a disabled or expired key and a suspended organization, with stubbed repo and resolvers
import { UnauthorizedException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { buildApiKeyIdentityContext } from '../api-key-identity';

const ORG_ID = 'org-1';
const USER_ID = 'user-1';
const KEY = { id: 'key-1', referenceId: USER_ID, name: 'key' };

type KeyRow = { organizationId: string; permissions: string | null; operatorScopeGranted: boolean; enabled?: boolean;
  expiresAt?: Date | null;
};

function build(keyRow: KeyRow, organization: { deletedAt: Date | null; suspendedAt: Date | null } = active()) {
  const logger = { error: vi.fn(), warn: vi.fn() };
  const deps = {
    prisma: { apiKey: { findUnique: vi.fn().mockResolvedValue(keyRow) } },
    repo: {
      findOrganizationMember: vi.fn().mockResolvedValue({
        role: 'member',
        assignedRoleId: 'role-member',
        organization: { id: ORG_ID, isInstanceOperator: false, ...organization },
        user: { id: USER_ID, banned: false, banExpires: null },
      }),
    },
    rbacResolver: { resolveEffectivePermissions: vi.fn().mockResolvedValue(new Set<string>()) },
    operatorAudience: { resolvesOperatorScope: vi.fn().mockReturnValue(false) },
    logger,
  };
  return { logger, result: () => buildApiKeyIdentityContext(KEY, deps as never, { onStaffHost: false }) };
}

function active() {
  return { deletedAt: null, suspendedAt: null };
}

const enabledKey: KeyRow = { organizationId: ORG_ID, permissions: null, operatorScopeGranted: false, enabled: true };

describe('buildApiKeyIdentityContext', () => {
  it('builds the context for an enabled key of an active organization', async () => {
    const { result } = build(enabledKey);

    await expect(result()).resolves.toMatchObject({ organizationId: ORG_ID, apiKey: { id: KEY.id } });
  });

  it('rejects a key of a suspended organization', async () => {
    const { result } = build(enabledKey, { deletedAt: null, suspendedAt: new Date() });

    await expect(result()).rejects.toMatchObject({ status: 403 });
  });

  it('rejects a disabled key', async () => {
    const { result, logger } = build({ ...enabledKey, enabled: false });

    await expect(result()).rejects.toThrow(UnauthorizedException);
    expect(logger.error).toHaveBeenCalledWith('API key is disabled');
  });

  it('rejects a key row with no enabled value', async () => {
    const { enabled: _enabled, ...withoutEnabled } = enabledKey;
    const { result } = build(withoutEnabled);

    await expect(result()).rejects.toThrow(UnauthorizedException);
  });

  it('rejects a key whose expiry has passed', async () => {
    const { result, logger } = build({ ...enabledKey, expiresAt: new Date(Date.now() - 1000) });

    await expect(result()).rejects.toThrow(UnauthorizedException);
    expect(logger.warn).toHaveBeenCalledWith('API key is expired');
  });

  it('accepts a key with a future expiry and a key with none', async () => {
    const future = build({ ...enabledKey, expiresAt: new Date(Date.now() + 60_000) });
    const unlimited = build({ ...enabledKey, expiresAt: null });

    await expect(future.result()).resolves.toMatchObject({ organizationId: ORG_ID });
    await expect(unlimited.result()).resolves.toMatchObject({ organizationId: ORG_ID });
  });
});
