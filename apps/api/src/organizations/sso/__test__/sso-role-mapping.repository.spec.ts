import { describe, expect, it, vi } from 'vitest';

import { SsoRoleMappingsRepository } from '../sso-role-mapping.repository';

const PROVIDER_ID = 'org-1-provider';
const MAPPINGS = [{ externalValue: 'support', internalRoleId: 'role-support' }];
const FORWARDING_CONFIG = JSON.stringify({ clientId: 'client-1', mapping: { extraFields: { roles: 'roles' } } });

function build(provider: Record<string, unknown> | null) {
  const prisma = {
    ssoProvider: { findUnique: vi.fn().mockResolvedValue(provider) },
    ssoRoleMapping: { findMany: vi.fn().mockResolvedValue(MAPPINGS), findUnique: vi.fn().mockResolvedValue(null) },
  };
  const repository = new SsoRoleMappingsRepository(prisma as never);
  return { prisma, repository };
}

const providerRow = (overrides: Record<string, unknown> = {}) => ({
  rolesClaimName: 'roles',
  demoteOnMissingClaim: true,
  defaultRoleId: 'role-basic',
  oidcConfig: FORWARDING_CONFIG,
  ...overrides,
});

describe('SsoRoleMappingsRepository.findRoleSyncConfig', () => {
  it('reads the claim name, the demotion option, the default role and the stored config by provider id', async () => {
    const { prisma, repository } = build(providerRow());

    await repository.findRoleSyncConfig(PROVIDER_ID);

    expect(prisma.ssoProvider.findUnique).toHaveBeenCalledExactlyOnceWith({
      where: { providerId: PROVIDER_ID },
      select: { rolesClaimName: true, demoteOnMissingClaim: true, defaultRoleId: true, oidcConfig: true },
    });
  });

  it('returns the demotion rule when the option is on and the stored config forwards the claim', async () => {
    const { repository } = build(providerRow());

    await expect(repository.findRoleSyncConfig(PROVIDER_ID)).resolves.toEqual({
      claimName: 'roles',
      mappings: MAPPINGS,
      demotion: { defaultRoleId: 'role-basic', claimForwarded: true },
    });
  });

  it('returns no demotion rule when the option is off', async () => {
    const { repository } = build(providerRow({ demoteOnMissingClaim: false }));

    await expect(repository.findRoleSyncConfig(PROVIDER_ID)).resolves.toMatchObject({ demotion: null });
  });

  it('returns no demotion rule and reads no mapping when the provider has no claim name', async () => {
    const { prisma, repository } = build(providerRow({ rolesClaimName: null }));

    await expect(repository.findRoleSyncConfig(PROVIDER_ID)).resolves.toEqual({
      claimName: null,
      mappings: [],
      demotion: null,
    });
    expect(prisma.ssoRoleMapping.findMany).not.toHaveBeenCalled();
  });

  it('marks the claim as not forwarded when the stored config does not list it', async () => {
    const { repository } = build(providerRow({ oidcConfig: JSON.stringify({ clientId: 'client-1' }) }));

    await expect(repository.findRoleSyncConfig(PROVIDER_ID)).resolves.toMatchObject({
      demotion: { defaultRoleId: 'role-basic', claimForwarded: false },
    });
  });

  it('returns null for an unknown provider', async () => {
    const { repository } = build(null);

    await expect(repository.findRoleSyncConfig(PROVIDER_ID)).resolves.toBeNull();
  });
});

describe('SsoRoleMappingsRepository transaction client', () => {
  const buildMapping = () => {
    const delegate = () => ({
      findFirst: vi.fn().mockResolvedValue({ id: 'mapping-1' }),
      delete: vi.fn().mockResolvedValue({ id: 'mapping-1' }),
    });
    const prisma = { ssoRoleMapping: delegate() };
    const tx = { ssoRoleMapping: delegate() };
    return { prisma, tx, repository: new SsoRoleMappingsRepository(prisma as never) };
  };

  it('reads and deletes through the given transaction client and leaves the pooled client alone', async () => {
    const { prisma, tx, repository } = buildMapping();

    await repository.findByIdForProvider('mapping-1', PROVIDER_ID, tx as never);
    await repository.delete('mapping-1', tx as never);

    expect(tx.ssoRoleMapping.findFirst).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'mapping-1', providerId: PROVIDER_ID },
    });
    expect(tx.ssoRoleMapping.delete).toHaveBeenCalledExactlyOnceWith({ where: { id: 'mapping-1' } });
    expect(prisma.ssoRoleMapping.findFirst).not.toHaveBeenCalled();
    expect(prisma.ssoRoleMapping.delete).not.toHaveBeenCalled();
  });

  it('uses the pooled client when no transaction client is given', async () => {
    const { prisma, repository } = buildMapping();

    await repository.findByIdForProvider('mapping-1', PROVIDER_ID);
    await repository.delete('mapping-1');

    expect(prisma.ssoRoleMapping.findFirst).toHaveBeenCalledTimes(1);
    expect(prisma.ssoRoleMapping.delete).toHaveBeenCalledTimes(1);
  });
});

describe('SsoRoleMappingsRepository.findByExternalValue', () => {
  it('reads one mapping by the provider and external value key, through the transaction when given', async () => {
    const { prisma, repository } = build(null);
    const tx = { ssoRoleMapping: { findUnique: vi.fn().mockResolvedValue(MAPPINGS[0]) } };

    await expect(repository.findByExternalValue(PROVIDER_ID, 'support', tx as never)).resolves.toEqual(MAPPINGS[0]);

    expect(tx.ssoRoleMapping.findUnique).toHaveBeenCalledExactlyOnceWith({
      where: { providerId_externalValue: { providerId: PROVIDER_ID, externalValue: 'support' } },
    });
    expect(prisma.ssoRoleMapping.findUnique).not.toHaveBeenCalled();
  });
});
