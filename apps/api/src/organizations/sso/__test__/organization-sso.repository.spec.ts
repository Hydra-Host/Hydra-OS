import { describe, expect, it, vi } from 'vitest';

import { OrganizationSsoRepository } from '../organization-sso.repository';

const PROVIDER_ID = 'org-1-provider';

function build() {
  const prisma = {
    ssoProvider: {
      update: vi.fn().mockReturnValue('update-op'),
      updateMany: vi.fn().mockReturnValueOnce('displace-op').mockReturnValueOnce('verify-op'),
      updateManyAndReturn: vi.fn(),
      findMany: vi.fn().mockResolvedValue([]),
      findFirst: vi.fn().mockResolvedValue(null),
      findUnique: vi.fn().mockResolvedValue(null),
      delete: vi.fn().mockReturnValue('delete-op'),
    },
    member: { findFirst: vi.fn().mockResolvedValue(null) },
    organization: { findFirst: vi.fn().mockResolvedValue(null), findUnique: vi.fn().mockResolvedValue(null) },
    account: {
      deleteMany: vi.fn().mockReturnValue('purge-op'),
    },
    $transaction: vi.fn().mockResolvedValue(['first', 'second']),
  };
  const tx = {
    ssoProvider: { updateManyAndReturn: vi.fn(), deleteMany: vi.fn() },
    account: { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) },
  };
  prisma.$transaction.mockImplementation((work: unknown) =>
    typeof work === 'function' ? work(tx) : Promise.resolve(['first', 'second']),
  );
  const repository = new OrganizationSsoRepository(prisma as never);
  return { prisma, tx, repository };
}

const READ_ROW = {
  id: 'row-1',
  providerId: PROVIDER_ID,
  issuer: 'https://idp.example.com',
  domain: 'acme.com',
  oidcConfig: '{"clientId":"client-1"}',
  exactDomain: false,
  sessionsValidFrom: new Date('2026-01-15'),
  rolesClaimName: null,
  defaultRoleId: 'role-1',
  strict: true,
  breakGlassUserId: 'user-9',
  demoteOnMissingClaim: false,
  domainVerifiedAt: new Date('2026-02-01'),
  enabled: true,
  required: false,
  updatedAt: new Date('2026-03-01'),
};
const UNCHANGED_WHERE = {
  id: 'row-1',
  enabled: true,
  required: false,
  issuer: 'https://idp.example.com',
  domain: 'acme.com',
  oidcConfig: '{"clientId":"client-1"}',
  exactDomain: false,
  sessionsValidFrom: new Date('2026-01-15'),
  rolesClaimName: null,
  defaultRoleId: 'role-1',
  strict: true,
  breakGlassUserId: 'user-9',
  demoteOnMissingClaim: false,
  domainVerifiedAt: new Date('2026-02-01'),
};

describe('updateIfUnchanged', () => {
  it('writes only while the row still holds each value that the write checks read', async () => {
    const { prisma, repository } = build();
    const written = { ...READ_ROW, enabled: false };
    prisma.ssoProvider.updateManyAndReturn.mockResolvedValue([written]);

    await expect(repository.updateIfUnchanged(READ_ROW as never, { enabled: false })).resolves.toBe(written);
    expect(prisma.ssoProvider.updateManyAndReturn).toHaveBeenCalledWith({
      where: UNCHANGED_WHERE,
      data: { enabled: false },
    });
  });

  it('answers null when no row matches', async () => {
    const { prisma, repository } = build();
    prisma.ssoProvider.updateManyAndReturn.mockResolvedValue([]);
    await expect(repository.updateIfUnchanged(READ_ROW as never, { enabled: false })).resolves.toBeNull();
  });
});

describe('updateAndUnlinkAccountsIfUnchanged', () => {
  it('runs the guarded update and the account purge in one transaction and returns the row', async () => {
    const { prisma, tx, repository } = build();
    const written = { ...READ_ROW, issuer: 'https://new-idp.example.com' };
    tx.ssoProvider.updateManyAndReturn.mockResolvedValue([written]);

    const result = await repository.updateAndUnlinkAccountsIfUnchanged(READ_ROW as never, {
      issuer: 'https://new-idp.example.com',
    });

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.ssoProvider.updateManyAndReturn).toHaveBeenCalledWith({
      where: UNCHANGED_WHERE,
      data: { issuer: 'https://new-idp.example.com' },
    });
    expect(tx.account.deleteMany).toHaveBeenCalledWith({ where: { providerId: PROVIDER_ID } });
    expect(result).toBe(written);
  });

  it('keeps the linked accounts and answers null when no row matches', async () => {
    const { tx, repository } = build();
    tx.ssoProvider.updateManyAndReturn.mockResolvedValue([]);

    await expect(
      repository.updateAndUnlinkAccountsIfUnchanged(READ_ROW as never, { issuer: 'https://new-idp.example.com' }),
    ).resolves.toBeNull();
    expect(tx.account.deleteMany).not.toHaveBeenCalled();
  });
});

describe('scopeRegistered', () => {
  it('writes only to the registered row while no save has given it an organization', async () => {
    const { prisma, repository } = build();
    const written = { ...READ_ROW, organizationId: 'org-1' };
    prisma.ssoProvider.updateManyAndReturn.mockResolvedValue([written]);

    await expect(repository.scopeRegistered('row-1', { organizationId: 'org-1' })).resolves.toBe(written);
    expect(prisma.ssoProvider.updateManyAndReturn).toHaveBeenCalledWith({
      where: { id: 'row-1', organizationId: null },
      data: { organizationId: 'org-1' },
    });
  });

  it('answers null when no row matches', async () => {
    const { prisma, repository } = build();
    prisma.ssoProvider.updateManyAndReturn.mockResolvedValue([]);
    await expect(repository.scopeRegistered('row-1', { organizationId: 'org-1' })).resolves.toBeNull();
  });
});

describe('deleteWithLinkedAccountsIfUnchanged', () => {
  it('runs the guarded delete and the account purge in one transaction and returns the row', async () => {
    const { prisma, tx, repository } = build();
    tx.ssoProvider.deleteMany.mockResolvedValue({ count: 1 });

    const result = await repository.deleteWithLinkedAccountsIfUnchanged(READ_ROW as never);

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.ssoProvider.deleteMany).toHaveBeenCalledWith({ where: UNCHANGED_WHERE });
    expect(tx.account.deleteMany).toHaveBeenCalledWith({ where: { providerId: PROVIDER_ID } });
    expect(result).toBe(READ_ROW);
  });

  it('keeps the linked accounts and answers null when no row matches', async () => {
    const { tx, repository } = build();
    tx.ssoProvider.deleteMany.mockResolvedValue({ count: 0 });

    await expect(repository.deleteWithLinkedAccountsIfUnchanged(READ_ROW as never)).resolves.toBeNull();
    expect(tx.account.deleteMany).not.toHaveBeenCalled();
  });
});

describe('markDomainVerified', () => {
  it('displaces every other claim on the exact domain and verifies this one via compare-and-swap in one transaction', async () => {
    const { prisma, repository } = build();
    const at = new Date('2026-03-01');
    prisma.$transaction.mockResolvedValueOnce([{ count: 2 }, { count: 1 }]);
    const result = await repository.markDomainVerified(PROVIDER_ID, 'acme.com', 'tok-1', at);
    expect(prisma.$transaction).toHaveBeenCalledWith(['displace-op', 'verify-op']);
    expect(prisma.ssoProvider.updateMany).toHaveBeenNthCalledWith(1, {
      where: { domain: 'acme.com', providerId: { not: PROVIDER_ID } },
      data: { domainVerifiedAt: null, domainSupersededAt: at, enabled: false, required: false, strict: false },
    });
    expect(prisma.ssoProvider.updateMany).toHaveBeenNthCalledWith(2, {
      where: { providerId: PROVIDER_ID, domain: 'acme.com', domainVerificationToken: 'tok-1', domainVerifiedAt: null },
      data: { domainVerifiedAt: at, domainSupersededAt: null },
    });
    expect(result).toBe(1);
  });

  it('sets enabled in the same compare-and-swap when the caller passes a state', async () => {
    const { prisma, repository } = build();
    const at = new Date('2026-03-01');
    prisma.$transaction.mockResolvedValueOnce([{ count: 0 }, { count: 1 }]);
    await repository.markDomainVerified(PROVIDER_ID, 'acme.com', 'tok-1', at, { enabled: true });
    expect(prisma.ssoProvider.updateMany).toHaveBeenNthCalledWith(2, {
      where: { providerId: PROVIDER_ID, domain: 'acme.com', domainVerificationToken: 'tok-1', domainVerifiedAt: null },
      data: { domainVerifiedAt: at, domainSupersededAt: null, enabled: true },
    });
  });

  it('is a no-op that reports zero when the provider changed or was deleted between read and write', async () => {
    const { prisma, repository } = build();
    const at = new Date('2026-03-01');
    prisma.$transaction.mockResolvedValueOnce([{ count: 0 }, { count: 0 }]);
    const result = await repository.markDomainVerified(PROVIDER_ID, 'acme.com', 'tok-1', at);
    expect(result).toBe(0);
  });
});

describe('findAllVerified', () => {
  it('reads only rows with a verified domain', async () => {
    const { prisma, repository } = build();
    await repository.findAllVerified();
    expect(prisma.ssoProvider.findMany).toHaveBeenCalledWith({ where: { domainVerifiedAt: { not: null } } });
  });
});

describe('findLockGateInfo', () => {
  it('returns null when no provider is configured for the organization', async () => {
    const { repository } = build();
    const result = await repository.findLockGateInfo('org-1');
    expect(result).toBeNull();
  });

  it('projects domain, enabled, claim name, and the role-mapping count in one query', async () => {
    const { prisma, repository } = build();
    prisma.ssoProvider.findFirst.mockResolvedValue({
      domain: 'acme.com',
      exactDomain: false,
      enabled: true,
      rolesClaimName: 'roles',
      _count: { roleMappings: 3 },
    });

    const result = await repository.findLockGateInfo('org-1');

    expect(prisma.ssoProvider.findFirst).toHaveBeenCalledWith({
      where: { organizationId: 'org-1' },
      select: {
        domain: true,
        exactDomain: true,
        enabled: true,
        rolesClaimName: true,
        _count: { select: { roleMappings: true } },
      },
    });
    expect(result).toEqual({
      domain: 'acme.com',
      exactDomain: false,
      enabled: true,
      rolesClaimName: 'roles',
      roleMappingCount: 3,
    });
  });

  it('projects exactDomain for the lock gate', async () => {
    const { prisma, repository } = build();
    prisma.ssoProvider.findFirst.mockResolvedValue({
      domain: 'acme.com',
      exactDomain: true,
      enabled: true,
      rolesClaimName: 'roles',
      _count: { roleMappings: 1 },
    });

    await expect(repository.findLockGateInfo('org-1')).resolves.toMatchObject({ exactDomain: true });
  });
});

describe('findProvisioningRule', () => {
  it('findProvisioningRule returns null for an unknown provider', async () => {
    const { repository } = build();
    await expect(repository.findProvisioningRule(PROVIDER_ID)).resolves.toBeNull();
  });

  it('findProvisioningRule projects domain, exactDomain and defaultRoleId and nothing else', async () => {
    const { prisma, repository } = build();
    const rule = { domain: 'acme.com', exactDomain: true, defaultRoleId: 'role-1' };
    prisma.ssoProvider.findUnique.mockResolvedValue(rule);

    await expect(repository.findProvisioningRule(PROVIDER_ID)).resolves.toEqual(rule);
    expect(prisma.ssoProvider.findUnique).toHaveBeenCalledWith({
      where: { providerId: PROVIDER_ID },
      select: { domain: true, exactDomain: true, defaultRoleId: true },
    });
  });

  it('findProvisioningRule reads through the transaction client when the caller passes one', async () => {
    const { prisma, repository } = build();
    const rule = { domain: 'acme.com', exactDomain: false, defaultRoleId: 'role-2' };
    const tx = { ssoProvider: { findUnique: vi.fn().mockResolvedValue(rule) } };

    await expect(repository.findProvisioningRule(PROVIDER_ID, tx as never)).resolves.toEqual(rule);
    expect(tx.ssoProvider.findUnique).toHaveBeenCalledTimes(1);
    expect(prisma.ssoProvider.findUnique).not.toHaveBeenCalled();
  });
});

describe('recordRoleSyncDiagnostic', () => {
  it('writes the most-recent-success snapshot fields', async () => {
    const { prisma, repository } = build();
    const verifiedAt = new Date('2026-03-01');

    await repository.recordRoleSyncDiagnostic(PROVIDER_ID, {
      claimValue: 'Admin',
      resolvedRoleId: 'role-admin',
      verifiedAt,
    });

    expect(prisma.ssoProvider.update).toHaveBeenCalledWith({
      where: { providerId: PROVIDER_ID },
      data: {
        lastRoleSyncVerifiedAt: verifiedAt,
        lastRoleSyncClaimValue: 'Admin',
        lastRoleSyncResolvedRoleId: 'role-admin',
      },
    });
  });
});

describe('findStrictByBreakGlassUser', () => {
  it('reads the strict providers that name the user', async () => {
    const { prisma, repository } = build();
    prisma.ssoProvider.findMany.mockResolvedValue([
      { providerId: 'org-acme', organizationId: 'org-acme-id' },
      { providerId: 'orphan', organizationId: null },
    ]);

    await expect(repository.findStrictByBreakGlassUser('user-1')).resolves.toEqual([
      { providerId: 'org-acme', organizationId: 'org-acme-id' },
    ]);

    expect(prisma.ssoProvider.findMany).toHaveBeenCalledExactlyOnceWith({
      where: { breakGlassUserId: 'user-1', strict: true, organizationId: { not: null } },
      select: { providerId: true, organizationId: true },
    });
  });
});

describe('findOperatorOrganizationId', () => {
  it('returns the configured id without a query', async () => {
    const { prisma, repository } = build();

    await expect(repository.findOperatorOrganizationId('operator-org')).resolves.toBe('operator-org');
    expect(prisma.organization.findFirst).not.toHaveBeenCalled();
  });

  it('falls back to the organization that holds the designation flag', async () => {
    const { prisma, repository } = build();
    prisma.organization.findFirst.mockResolvedValue({ id: 'flagged-org' });

    await expect(repository.findOperatorOrganizationId(null)).resolves.toBe('flagged-org');
    expect(prisma.organization.findFirst).toHaveBeenCalledExactlyOnceWith({
      where: { isInstanceOperator: true },
      select: { id: true },
    });
  });

  it('returns null when nothing is configured and no organization is flagged', async () => {
    const { repository } = build();

    await expect(repository.findOperatorOrganizationId(null)).resolves.toBeNull();
  });
});

describe('findOrganizationIdOfProvider', () => {
  it('reads only the organization of the provider', async () => {
    const { prisma, repository } = build();
    prisma.ssoProvider.findUnique.mockResolvedValue({ organizationId: 'org-acme-id' });

    await expect(repository.findOrganizationIdOfProvider(PROVIDER_ID)).resolves.toBe('org-acme-id');
    expect(prisma.ssoProvider.findUnique).toHaveBeenCalledExactlyOnceWith({
      where: { providerId: PROVIDER_ID },
      select: { organizationId: true },
    });
  });

  it.each([[null], [{ organizationId: null }]])(
    'is null for an unknown provider and for one with no organization (%j)',
    async (row) => {
      const { prisma, repository } = build();
      prisma.ssoProvider.findUnique.mockResolvedValue(row);

      await expect(repository.findOrganizationIdOfProvider(PROVIDER_ID)).resolves.toBeNull();
    },
  );
});

describe('isProviderOfOrganization', () => {
  it('compares the organization of the provider and reads nothing else', async () => {
    const { prisma, repository } = build();
    prisma.ssoProvider.findUnique.mockResolvedValue({ organizationId: 'operator-org' });

    await expect(repository.isProviderOfOrganization(PROVIDER_ID, 'operator-org')).resolves.toBe(true);
    await expect(repository.isProviderOfOrganization(PROVIDER_ID, 'customer-org')).resolves.toBe(false);
    expect(prisma.ssoProvider.findUnique).toHaveBeenCalledWith({
      where: { providerId: PROVIDER_ID },
      select: { organizationId: true },
    });
  });

  it.each([[null], [{ organizationId: null }]])(
    'is false for an unknown provider and for one with no organization (%j)',
    async (row) => {
      const { prisma, repository } = build();
      prisma.ssoProvider.findUnique.mockResolvedValue(row);

      await expect(repository.isProviderOfOrganization(PROVIDER_ID, 'operator-org')).resolves.toBe(false);
    },
  );
});

describe('findDomainsOfOrganization', () => {
  it('reads only the domains of the providers of that organization', async () => {
    const { prisma, repository } = build();
    prisma.ssoProvider.findMany.mockResolvedValue([{ domain: 'operator.example' }, { domain: 'corp.example' }]);

    await expect(repository.findDomainsOfOrganization('operator-org')).resolves.toEqual([
      'operator.example',
      'corp.example',
    ]);
    expect(prisma.ssoProvider.findMany).toHaveBeenCalledExactlyOnceWith({
      where: { organizationId: 'operator-org' },
      select: { domain: true },
    });
  });
});

describe('findBreakGlassCandidate', () => {
  it('reads the break-glass candidate of one organization with the role, the ban and the password account', async () => {
    const { prisma, repository } = build();
    prisma.member.findFirst.mockResolvedValue({
      assignedRoleId: 'role-owner',
      user: { banned: false, banExpires: null, _count: { accounts: 1 } },
    });

    await expect(repository.findBreakGlassCandidate('org-1', 'user-9')).resolves.toEqual({
      assignedRoleId: 'role-owner',
      banned: false,
      banExpires: null,
      hasPassword: true,
    });

    expect(prisma.member.findFirst).toHaveBeenCalledExactlyOnceWith({
      where: { organizationId: 'org-1', userId: 'user-9', deletedAt: null },
      select: {
        assignedRoleId: true,
        user: {
          select: {
            banned: true,
            banExpires: true,
            _count: { select: { accounts: { where: { providerId: 'credential' } } } },
          },
        },
      },
    });
  });

  it('reports no password for a member whose only accounts are sso links', async () => {
    const { prisma, repository } = build();
    prisma.member.findFirst.mockResolvedValue({
      assignedRoleId: 'role-owner',
      user: { banned: false, banExpires: null, _count: { accounts: 0 } },
    });

    await expect(repository.findBreakGlassCandidate('org-1', 'user-9')).resolves.toMatchObject({ hasPassword: false });
  });

  it('answers null for a user who is not a live member of the organization', async () => {
    const { repository } = build();

    await expect(repository.findBreakGlassCandidate('org-1', 'user-9')).resolves.toBeNull();
  });
});

describe('claim lookups', () => {
  it('reads the claims of the operator organization only', async () => {
    const { prisma, repository } = build();
    const claims = [{ organizationId: 'org-operator', domain: 'operator.example', issuer: 'https://auth.operator.example' }];
    prisma.ssoProvider.findMany.mockResolvedValue(claims);

    await expect(repository.findOperatorClaims()).resolves.toEqual(claims);
    expect(prisma.ssoProvider.findMany).toHaveBeenCalledWith({
      where: { organization: { isInstanceOperator: true } },
      select: { organizationId: true, domain: true, issuer: true },
    });
  });

  it('reads the claims of the configured operator id beside those of the flagged organization', async () => {
    const { prisma, repository } = build();

    await repository.findOperatorClaims('org-operator');

    expect(prisma.ssoProvider.findMany).toHaveBeenCalledWith({
      where: { organization: { OR: [{ isInstanceOperator: true }, { id: 'org-operator' }] } },
      select: { organizationId: true, domain: true, issuer: true },
    });
  });

  it('reads the operator flag of one organization', async () => {
    const { prisma, repository } = build();
    prisma.organization.findUnique.mockResolvedValueOnce({ isInstanceOperator: true }).mockResolvedValueOnce(null);

    await expect(repository.isOperatorOrganization('org-operator')).resolves.toBe(true);
    await expect(repository.isOperatorOrganization('org-gone')).resolves.toBe(false);
    expect(prisma.organization.findUnique).toHaveBeenCalledWith({
      where: { id: 'org-operator' },
      select: { isInstanceOperator: true },
    });
  });

  it('reads the verified holder of a domain and no unverified claim', async () => {
    const { prisma, repository } = build();
    prisma.ssoProvider.findFirst.mockResolvedValue({ organizationId: 'org-owner' });

    await expect(repository.findVerifiedClaimOfDomain('acme.example')).resolves.toEqual({ organizationId: 'org-owner' });
    expect(prisma.ssoProvider.findFirst).toHaveBeenCalledWith({
      where: { domain: 'acme.example', domainVerifiedAt: { not: null } },
      select: { organizationId: true },
    });
  });
});
