// Proves the operator SSO seed reconciles the provider row and role mappings from the environment.
// Setup: a real OrganizationSsoProviderWriter over mocked repositories and a mocked OIDC discovery.
import { NotFoundException } from '@nestjs/common';
import { RbacService } from '@repo/auth/rbac';
import { Prisma } from '@repo/database';
import { decryptSsoClientSecret, encryptSsoClientSecret } from '@repo/sso';
import { describe, expect, it, vi } from 'vitest';

import { MAIN_APP_PERMISSIONS, MAIN_APP_SYSTEM_ROLES } from '../../../permissions/permissions.constants';
import { operatorSsoMappingsFromEnv, parseOperatorSsoEnv, seedOperatorSso } from '../operator-sso-seed';
import {
  OrganizationSsoProviderWriter,
  ssoProviderIdForOrganization,
  storedConfigForwardsClaim,
} from '../organization-sso-provider.writer';
import type { SsoProviderCreate, SsoProviderWrite } from '../organization-sso.repository';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const PROVIDER_ID = ssoProviderIdForOrganization(ORG_ID);
const PEPPER = 'test-better-auth-secret-at-least-32-chars-long';
const ISSUER = 'https://idp.example.com';

const envFixture = (overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => ({
  HYDRAOS_OPERATOR_ORG_ID: ORG_ID,
  HYDRAOS_BOOTSTRAP_SSO_ISSUER: ISSUER,
  HYDRAOS_BOOTSTRAP_SSO_CLIENT_ID: 'client-1',
  HYDRAOS_BOOTSTRAP_SSO_CLIENT_SECRET: 'secret-1',
  HYDRAOS_BOOTSTRAP_SSO_DOMAIN: 'Example.com',
  HYDRAOS_BOOTSTRAP_SSO_ROLES_CLAIM: 'groups',
  ...overrides,
});

const rowFixture = (overrides: Record<string, unknown> = {}) => ({
  id: 'row-1',
  issuer: ISSUER,
  domain: 'example.com',
  oidcConfig: JSON.stringify({
    issuer: ISSUER,
    clientId: 'client-1',
    clientSecret: encryptSsoClientSecret(PEPPER, 'secret-1'),
    discoveryEndpoint: `${ISSUER}/.well-known/openid-configuration`,
  }),
  samlConfig: null,
  providerId: PROVIDER_ID,
  userId: null,
  organizationId: ORG_ID,
  enabled: true,
  required: false,
  exactDomain: false,
  defaultRoleId: null,
  domainVerificationToken: 'tok-1',
  domainVerifiedAt: new Date('2026-01-01'),
  domainSupersededAt: null,
  rolesClaimName: 'groups',
  lastRoleSyncVerifiedAt: null,
  lastRoleSyncClaimValue: null,
  lastRoleSyncResolvedRoleId: null,
  createdAt: new Date('2026-01-01'),
  updatedAt: new Date('2026-01-02'),
  ...overrides,
});

const discoveredFor = (issuer: string) => ({
  issuer,
  discoveryEndpoint: `${issuer}/.well-known/openid-configuration`,
  authorizationEndpoint: `${issuer}/authorize`,
  tokenEndpoint: `${issuer}/token`,
  jwksEndpoint: `${issuer}/jwks`,
  userInfoEndpoint: `${issuer}/userinfo`,
  tokenEndpointAuthentication: 'client_secret_basic' as const,
});

const roleFixture = (slug: string, overrides: Record<string, unknown> = {}) => ({
  id: `role-${slug}`,
  slug,
  organizationId: null,
  isOwnerCapable: false,
  ...overrides,
});

function build(
  opts: {
    existing?: ReturnType<typeof rowFixture> | null;
    organizationExists?: boolean;
    discoveryError?: Error;
    roles?: ReturnType<typeof roleFixture>[];
    mappings?: { externalValue: string; internalRoleId: string }[];
    verifiedCount?: number;
  } = {},
) {
  const base = opts.existing ?? rowFixture({ domainVerifiedAt: null, enabled: false });
  const repo = {
    findByProviderId: vi.fn().mockResolvedValue(opts.existing ?? null),
    create: vi.fn((data: SsoProviderCreate) => Promise.resolve({ ...base, ...data })),
    update: vi.fn((_providerId: string, data: SsoProviderWrite) => Promise.resolve({ ...base, ...data })),
    updateIfUnchanged: vi.fn((_read: unknown, data: SsoProviderWrite) => Promise.resolve({ ...base, ...data })),
    updateAndUnlinkAccountsIfUnchanged: vi.fn((_read: unknown, data: SsoProviderWrite) =>
      Promise.resolve({ ...base, ...data }),
    ),
    markDomainVerified: vi.fn().mockResolvedValue(opts.verifiedCount ?? 1),
  };
  const discover = opts.discoveryError
    ? vi.fn().mockRejectedValue(opts.discoveryError)
    : vi.fn((issuer: string) => Promise.resolve(discoveredFor(issuer)));
  const logger = { log: vi.fn(), warn: vi.fn() };
  const roleMappings = {
    findAllForProvider: vi.fn().mockResolvedValue(opts.mappings ?? []),
    upsert: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
  };
  const rbac = {
    listOrganizationRoles: vi.fn().mockResolvedValue(opts.roles ?? []),
    getRoleById: vi.fn((roleId: string, _organizationId: string, _tx?: unknown) => {
      const role = (opts.roles ?? []).find((candidate) => candidate.id === roleId);
      return role ? Promise.resolve(role) : Promise.reject(new NotFoundException('Role not found'));
    }),
    withOwnerLock: vi.fn((_organizationId: string, action: (tx: unknown) => unknown) => action(LOCK_TX)),
  };
  const deps = {
    writer: new OrganizationSsoProviderWriter(repo as never, discover, logger, PEPPER),
    repository: repo as never,
    roleMappings: roleMappings as never,
    rbac: rbac as never,
    organizationExists: vi.fn().mockResolvedValue(opts.organizationExists ?? true),
    logger,
  };
  return { deps, repo, discover, logger, roleMappings, rbac };
}

const LOCK_TX = { transaction: 'role-lock' };

const expectNoProviderWrite = (repo: ReturnType<typeof build>['repo']) => {
  expect(repo.create).not.toHaveBeenCalled();
  expect(repo.update).not.toHaveBeenCalled();
  expect(repo.updateIfUnchanged).not.toHaveBeenCalled();
  expect(repo.updateAndUnlinkAccountsIfUnchanged).not.toHaveBeenCalled();
  expect(repo.markDomainVerified).not.toHaveBeenCalled();
};

describe('parseOperatorSsoEnv', () => {
  it.each([undefined, '', '   '])('returns null when the issuer is %j', (issuer) => {
    expect(parseOperatorSsoEnv(envFixture({ HYDRAOS_BOOTSTRAP_SSO_ISSUER: issuer }))).toBeNull();
  });

  it('reads the role mappings alone while the issuer is unset', () => {
    const config = parseOperatorSsoEnv(
      envFixture({ HYDRAOS_BOOTSTRAP_SSO_ISSUER: '', HYDRAOS_BOOTSTRAP_SSO_ROLE_MAPPINGS: '{"a":"admin"}' }),
    );
    expect(config).toEqual({ mode: 'mappings', organizationId: ORG_ID, roleMappings: { a: 'admin' } });
  });

  it('returns null for an empty mapping object while the issuer is unset', () => {
    expect(
      parseOperatorSsoEnv({ HYDRAOS_OPERATOR_ORG_ID: ORG_ID, HYDRAOS_BOOTSTRAP_SSO_ROLE_MAPPINGS: '{}' }),
    ).toBeNull();
  });

  it('rejects role mappings with no issuer and no operator organization', () => {
    expect(() => parseOperatorSsoEnv({ HYDRAOS_BOOTSTRAP_SSO_ROLE_MAPPINGS: '{"a":"admin"}' })).toThrow(
      'HYDRAOS_OPERATOR_ORG_ID is required when HYDRAOS_BOOTSTRAP_SSO_ROLE_MAPPINGS is set',
    );
  });

  it('rejects malformed role mappings while the issuer is unset', () => {
    expect(() =>
      parseOperatorSsoEnv({ HYDRAOS_OPERATOR_ORG_ID: ORG_ID, HYDRAOS_BOOTSTRAP_SSO_ROLE_MAPPINGS: 'not json' }),
    ).toThrow('HYDRAOS_BOOTSTRAP_SSO_ROLE_MAPPINGS');
  });

  it.each([
    'HYDRAOS_BOOTSTRAP_SSO_CLIENT_ID',
    'HYDRAOS_BOOTSTRAP_SSO_CLIENT_SECRET',
    'HYDRAOS_BOOTSTRAP_SSO_DOMAIN',
    'HYDRAOS_OPERATOR_ORG_ID',
  ])('rejects a set issuer without %s', (key) => {
    expect(() => parseOperatorSsoEnv(envFixture({ [key]: '' }))).toThrow(key);
  });

  it.each(['not json', '["admin"]', '{"idp-admins":1}'])('rejects role mappings %j', (raw) => {
    expect(() => parseOperatorSsoEnv(envFixture({ HYDRAOS_BOOTSTRAP_SSO_ROLE_MAPPINGS: raw }))).toThrow(
      'HYDRAOS_BOOTSTRAP_SSO_ROLE_MAPPINGS',
    );
  });

  it('treats an empty optional value as unset', () => {
    const config = parseOperatorSsoEnv(
      envFixture({ HYDRAOS_BOOTSTRAP_SSO_ROLES_CLAIM: '', HYDRAOS_BOOTSTRAP_SSO_ROLE_MAPPINGS: '' }),
    );
    expect(config).toMatchObject({ mode: 'provider', rolesClaimName: undefined, roleMappings: {} });
  });
});

describe('operatorSsoMappingsFromEnv', () => {
  const mappings = '{"a":"admin"}';

  it('gives the mappings of an environment with role mappings and no issuer', () => {
    expect(
      operatorSsoMappingsFromEnv({ HYDRAOS_OPERATOR_ORG_ID: ORG_ID, HYDRAOS_BOOTSTRAP_SSO_ROLE_MAPPINGS: mappings }),
    ).toEqual({ mode: 'mappings', organizationId: ORG_ID, roleMappings: { a: 'admin' } });
  });

  it('gives null when the environment has an issuer', () => {
    expect(operatorSsoMappingsFromEnv(envFixture({ HYDRAOS_BOOTSTRAP_SSO_ROLE_MAPPINGS: mappings }))).toBeNull();
  });

  it('gives null when the role mappings are unset', () => {
    expect(operatorSsoMappingsFromEnv({ HYDRAOS_OPERATOR_ORG_ID: ORG_ID })).toBeNull();
  });

  it.each([
    { HYDRAOS_BOOTSTRAP_SSO_ROLE_MAPPINGS: mappings },
    { HYDRAOS_OPERATOR_ORG_ID: ORG_ID, HYDRAOS_BOOTSTRAP_SSO_ROLE_MAPPINGS: 'not json' },
  ])('gives null and does not throw on the invalid environment %j', (env) => {
    expect(operatorSsoMappingsFromEnv(env)).toBeNull();
  });
});

describe('seedOperatorSso', () => {
  it('does nothing when the issuer is unset', async () => {
    const { deps, repo, discover } = build();
    await expect(seedOperatorSso(deps, envFixture({ HYDRAOS_BOOTSTRAP_SSO_ISSUER: '' }))).resolves.toEqual({
      status: 'disabled',
    });
    expect(deps.organizationExists).not.toHaveBeenCalled();
    expect(repo.findByProviderId).not.toHaveBeenCalled();
    expect(discover).not.toHaveBeenCalled();
    expectNoProviderWrite(repo);
  });

  it('fails without a write when the operator organization does not exist', async () => {
    const { deps, repo } = build({ organizationExists: false });
    await expect(seedOperatorSso(deps, envFixture())).rejects.toThrow(ORG_ID);
    expectNoProviderWrite(repo);
  });

  it('creates the provider, then verifies the domain and enables it in one step', async () => {
    const { deps, repo, logger } = build();
    const result = await seedOperatorSso(deps, envFixture());

    expect(result).toMatchObject({ status: 'created', providerId: PROVIDER_ID, domainVerified: true });
    expect(repo.create).toHaveBeenCalledTimes(1);
    const created = repo.create.mock.calls[0][0];
    expect(created).toMatchObject({
      providerId: PROVIDER_ID,
      organizationId: ORG_ID,
      issuer: ISSUER,
      domain: 'example.com',
      enabled: false,
      required: false,
      rolesClaimName: 'groups',
    });
    expect(created).not.toHaveProperty('userId');
    const stored = JSON.parse(created.oidcConfig);
    expect(stored.clientId).toBe('client-1');
    expect(stored.clientSecret).not.toBe('secret-1');
    expect(decryptSsoClientSecret(PEPPER, stored.clientSecret)).toBe('secret-1');
    expect(stored.mapping.extraFields).toEqual({ groups: 'groups' });
    expect(storedConfigForwardsClaim(created.oidcConfig, 'groups')).toBe(true);
    expect(repo.markDomainVerified).toHaveBeenCalledWith(
      PROVIDER_ID,
      'example.com',
      created.domainVerificationToken,
      expect.any(Date),
      { enabled: true },
    );
    expect(logger.log).toHaveBeenCalledTimes(1);
    expect(logger.log.mock.calls[0][0]).toContain('created');
    expect(logger.log.mock.calls[0][0]).not.toContain('secret-1');
  });

  it('writes nothing when the row already matches the environment', async () => {
    const { deps, repo, discover, logger } = build({ existing: rowFixture() });
    const result = await seedOperatorSso(deps, envFixture());

    expect(result).toMatchObject({ status: 'unchanged', domainVerified: false });
    expect(discover).not.toHaveBeenCalled();
    expectNoProviderWrite(repo);
    expect(logger.log.mock.calls[0][0]).toContain('unchanged');
  });

  it('leaves a verified provider that a person disabled as it is', async () => {
    const { deps, repo } = build({ existing: rowFixture({ enabled: false }) });
    await expect(seedOperatorSso(deps, envFixture())).resolves.toMatchObject({ status: 'unchanged' });
    expectNoProviderWrite(repo);
  });

  it('keeps the stored roles claim when the environment names none', async () => {
    const { deps, repo } = build({ existing: rowFixture() });
    await expect(
      seedOperatorSso(deps, envFixture({ HYDRAOS_BOOTSTRAP_SSO_ROLES_CLAIM: undefined })),
    ).resolves.toMatchObject({
      status: 'unchanged',
    });
    expectNoProviderWrite(repo);
  });

  it('writes a config that forwards the stored roles claim when the row has demotion on and its config does not', async () => {
    const { deps, repo } = build({ existing: rowFixture({ demoteOnMissingClaim: true }) });

    const result = await seedOperatorSso(deps, envFixture());

    expect(result).toMatchObject({ status: 'updated' });
    expect(repo.updateAndUnlinkAccountsIfUnchanged).not.toHaveBeenCalled();
    expect(repo.updateIfUnchanged).toHaveBeenCalledTimes(1);
    const write = repo.updateIfUnchanged.mock.calls[0][1];
    expect(storedConfigForwardsClaim(write.oidcConfig ?? null, 'groups')).toBe(true);
  });

  it('updates in place when the client secret changed', async () => {
    const { deps, repo } = build({ existing: rowFixture({ required: true }) });
    const result = await seedOperatorSso(deps, envFixture({ HYDRAOS_BOOTSTRAP_SSO_CLIENT_SECRET: 'secret-2' }));

    expect(result).toMatchObject({ status: 'updated', domainVerified: false });
    expect(repo.updateAndUnlinkAccountsIfUnchanged).not.toHaveBeenCalled();
    expect(repo.updateIfUnchanged).toHaveBeenCalledTimes(1);
    const write = repo.updateIfUnchanged.mock.calls[0][1];
    expect(write).toMatchObject({ enabled: true, required: true, issuer: ISSUER, domain: 'example.com' });
    expect(write).not.toHaveProperty('domainVerifiedAt');
    expect(decryptSsoClientSecret(PEPPER, JSON.parse(write.oidcConfig ?? '').clientSecret)).toBe('secret-2');
    expect(repo.markDomainVerified).not.toHaveBeenCalled();
  });

  it('encrypts the secret again and unlinks no account when another pepper encrypted the stored one', async () => {
    const otherPepper = 'secret-of-an-earlier-allocation-at-least-32-chars';
    const oidcConfig = JSON.stringify({
      issuer: ISSUER,
      clientId: 'client-1',
      clientSecret: encryptSsoClientSecret(otherPepper, 'secret-1'),
    });
    const { deps, repo, logger } = build({ existing: rowFixture({ oidcConfig, required: true }) });
    const result = await seedOperatorSso(deps, envFixture());

    expect(result).toMatchObject({ status: 'updated', domainVerified: false });
    expect(repo.updateAndUnlinkAccountsIfUnchanged).not.toHaveBeenCalled();
    expect(repo.updateIfUnchanged).toHaveBeenCalledTimes(1);
    const write = repo.updateIfUnchanged.mock.calls[0][1];
    expect(write).toMatchObject({ enabled: true, required: true });
    expect(write).not.toHaveProperty('domainVerifiedAt');
    expect(decryptSsoClientSecret(PEPPER, JSON.parse(write.oidcConfig ?? '').clientSecret)).toBe('secret-1');
    expect(repo.markDomainVerified).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][0]).not.toContain('secret-1');
  });

  it('unlinks accounts when the issuer changed and keeps the verified domain', async () => {
    const { deps, repo } = build({ existing: rowFixture() });
    const result = await seedOperatorSso(
      deps,
      envFixture({ HYDRAOS_BOOTSTRAP_SSO_ISSUER: 'https://idp2.example.com' }),
    );

    expect(result).toMatchObject({ status: 'updated', domainVerified: false });
    expect(repo.updateIfUnchanged).not.toHaveBeenCalled();
    expect(repo.updateAndUnlinkAccountsIfUnchanged).toHaveBeenCalledTimes(1);
    expect(repo.updateAndUnlinkAccountsIfUnchanged.mock.calls[0][1]).toMatchObject({
      issuer: 'https://idp2.example.com',
      enabled: true,
      required: false,
    });
    expect(repo.markDomainVerified).not.toHaveBeenCalled();
  });

  it('unlinks accounts and verifies the new domain when the domain changed', async () => {
    const { deps, repo } = build({ existing: rowFixture({ required: true }) });
    const result = await seedOperatorSso(deps, envFixture({ HYDRAOS_BOOTSTRAP_SSO_DOMAIN: 'other.example.org' }));

    expect(result).toMatchObject({ status: 'updated', domainVerified: true });
    const write = repo.updateAndUnlinkAccountsIfUnchanged.mock.calls[0][1];
    expect(write).toMatchObject({
      domain: 'other.example.org',
      enabled: false,
      required: false,
      domainVerifiedAt: null,
      domainSupersededAt: null,
    });
    expect(repo.markDomainVerified).toHaveBeenCalledWith(
      PROVIDER_ID,
      'other.example.org',
      write.domainVerificationToken,
      expect.any(Date),
      { enabled: true },
    );
  });

  it('verifies again when another organization displaced the claim', async () => {
    const existing = rowFixture({ domainVerifiedAt: null, domainSupersededAt: new Date('2026-02-01'), enabled: false });
    const { deps, repo } = build({ existing });
    const result = await seedOperatorSso(deps, envFixture());

    expect(result).toMatchObject({ status: 'updated', domainVerified: true });
    expect(repo.updateIfUnchanged).not.toHaveBeenCalled();
    expect(repo.markDomainVerified).toHaveBeenCalledWith(PROVIDER_ID, 'example.com', 'tok-1', expect.any(Date), {
      enabled: true,
    });
  });

  it('fails when the row changed under the domain verification', async () => {
    const { deps } = build({ verifiedCount: 0 });
    await expect(seedOperatorSso(deps, envFixture())).rejects.toThrow('changed while its domain was verified');
  });

  it('never writes required = true', async () => {
    const { deps, repo } = build();
    await seedOperatorSso(deps, envFixture());
    expect(repo.create.mock.calls[0][0].required).toBe(false);
    expect(repo.markDomainVerified.mock.calls[0][4]).toEqual({ enabled: true });
  });

  it('leaves the rest to the other replica when the create loses the providerId race', async () => {
    const { deps, repo, roleMappings, logger } = build();
    repo.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' }),
    );
    await expect(
      seedOperatorSso(deps, envFixture({ HYDRAOS_BOOTSTRAP_SSO_ROLE_MAPPINGS: '{"idp-admins":"admin"}' })),
    ).resolves.toEqual({ status: 'created-elsewhere', providerId: PROVIDER_ID });
    expect(repo.markDomainVerified).not.toHaveBeenCalled();
    expect(roleMappings.upsert).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('fails when the create fails for another reason', async () => {
    const { deps, repo } = build();
    repo.create.mockRejectedValueOnce(new Error('connection lost'));
    await expect(seedOperatorSso(deps, envFixture())).rejects.toThrow('connection lost');
  });

  it('fails on a discovery error and creates no row', async () => {
    const { deps, repo, roleMappings } = build({ discoveryError: new Error('connect ECONNREFUSED') });
    await expect(
      seedOperatorSso(deps, envFixture({ HYDRAOS_BOOTSTRAP_SSO_ROLE_MAPPINGS: '{"idp-admins":"admin"}' })),
    ).rejects.toThrow('The issuer could not be verified.');
    expectNoProviderWrite(repo);
    expect(roleMappings.upsert).not.toHaveBeenCalled();
  });

  it('fails on a discovery error and leaves an existing row as it is', async () => {
    const { deps, repo } = build({ existing: rowFixture(), discoveryError: new Error('timeout') });
    await expect(seedOperatorSso(deps, envFixture({ HYDRAOS_BOOTSTRAP_SSO_CLIENT_ID: 'client-2' }))).rejects.toThrow(
      'The issuer could not be verified.',
    );
    expectNoProviderWrite(repo);
  });

  it('rejects a consumer email domain before any read', async () => {
    const { deps, repo } = build();
    await expect(seedOperatorSso(deps, envFixture({ HYDRAOS_BOOTSTRAP_SSO_DOMAIN: 'gmail.com' }))).rejects.toThrow(
      'Consumer email domains',
    );
    expect(repo.findByProviderId).not.toHaveBeenCalled();
  });
});

describe('seedOperatorSso role mappings', () => {
  const mappingsEnv = (mappings: Record<string, string>) =>
    envFixture({ HYDRAOS_BOOTSTRAP_SSO_ROLE_MAPPINGS: JSON.stringify(mappings) });

  it('upserts a mapping to the role with the slug', async () => {
    const { deps, roleMappings, rbac } = build({ existing: rowFixture(), roles: [roleFixture('admin')] });
    const result = await seedOperatorSso(deps, mappingsEnv({ 'idp-admins': 'admin' }));

    expect(rbac.listOrganizationRoles).toHaveBeenCalledWith(ORG_ID);
    expect(roleMappings.upsert).toHaveBeenCalledWith(PROVIDER_ID, 'idp-admins', 'role-admin', LOCK_TX);
    expect(result).toMatchObject({ status: 'unchanged', mappingsWritten: ['idp-admins'], mappingsSkipped: [] });
  });

  it('reads the role and writes each mapping inside its own role lock, with the client of that lock', async () => {
    const { deps, roleMappings, rbac } = build({
      existing: rowFixture(),
      roles: [roleFixture('admin'), roleFixture('reader')],
    });
    const lock = { open: false };
    const roleReads: boolean[] = [];
    const writes: boolean[] = [];
    rbac.withOwnerLock.mockImplementation(async (_organizationId: string, action: (tx: unknown) => unknown) => {
      lock.open = true;
      try {
        return await action(LOCK_TX);
      } finally {
        lock.open = false;
      }
    });
    rbac.getRoleById.mockImplementation((roleId: string) => {
      roleReads.push(lock.open);
      return Promise.resolve(roleFixture(roleId.replace('role-', ''), { id: roleId }));
    });
    roleMappings.upsert.mockImplementation(() => {
      writes.push(lock.open);
      return Promise.resolve(undefined);
    });

    await seedOperatorSso(deps, mappingsEnv({ 'idp-admins': 'admin', 'idp-readers': 'reader' }));

    expect(rbac.withOwnerLock).toHaveBeenCalledTimes(2);
    expect(rbac.withOwnerLock).toHaveBeenCalledWith(ORG_ID, expect.any(Function));
    expect(roleReads).toEqual([true, true]);
    expect(rbac.getRoleById).toHaveBeenCalledWith('role-admin', ORG_ID, LOCK_TX);
    expect(rbac.getRoleById).toHaveBeenCalledWith('role-reader', ORG_ID, LOCK_TX);
    expect(rbac.getRoleById.mock.invocationCallOrder[0]).toBeLessThan(roleMappings.upsert.mock.invocationCallOrder[0]);
    expect(writes).toEqual([true, true]);
    expect(roleMappings.upsert).toHaveBeenCalledWith(PROVIDER_ID, 'idp-admins', 'role-admin', LOCK_TX);
    expect(roleMappings.upsert).toHaveBeenCalledWith(PROVIDER_ID, 'idp-readers', 'role-reader', LOCK_TX);
  });

  it('skips a role that turned owner-capable before the lock, and still writes the others', async () => {
    const { deps, roleMappings, rbac, logger } = build({
      existing: rowFixture(),
      roles: [roleFixture('admin'), roleFixture('reader')],
    });
    rbac.getRoleById.mockImplementation((roleId: string) =>
      Promise.resolve(
        roleFixture(roleId.replace('role-', ''), { id: roleId, isOwnerCapable: roleId === 'role-admin' }),
      ),
    );

    const result = await seedOperatorSso(deps, mappingsEnv({ 'idp-admins': 'admin', 'idp-readers': 'reader' }));

    expect(roleMappings.upsert).toHaveBeenCalledTimes(1);
    expect(roleMappings.upsert).toHaveBeenCalledWith(PROVIDER_ID, 'idp-readers', 'role-reader', LOCK_TX);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      'Operator SSO role mapping idp-admins skipped: role "admin" is owner-capable',
    );
    expect(result).toMatchObject({ mappingsWritten: ['idp-readers'], mappingsSkipped: ['idp-admins'] });
    expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('mappingRoles=[idp-readers=role-reader(system)]'));
  });

  it('skips a role that is gone under the lock, and still writes the others', async () => {
    const { deps, roleMappings, rbac, logger } = build({
      existing: rowFixture(),
      roles: [roleFixture('admin'), roleFixture('reader')],
    });
    rbac.getRoleById.mockImplementation((roleId: string) =>
      roleId === 'role-admin'
        ? Promise.reject(new NotFoundException('Role not found'))
        : Promise.resolve(roleFixture('reader')),
    );

    const result = await seedOperatorSso(deps, mappingsEnv({ 'idp-admins': 'admin', 'idp-readers': 'reader' }));

    expect(roleMappings.upsert).toHaveBeenCalledTimes(1);
    expect(roleMappings.upsert).toHaveBeenCalledWith(PROVIDER_ID, 'idp-readers', 'role-reader', LOCK_TX);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith('Operator SSO role mapping idp-admins skipped: no role with slug "admin"');
    expect(result).toMatchObject({ mappingsWritten: ['idp-readers'], mappingsSkipped: ['idp-admins'] });
  });

  it('fails when the role read under the lock fails for a reason other than a missing role', async () => {
    const { deps, roleMappings, rbac } = build({ existing: rowFixture(), roles: [roleFixture('admin')] });
    rbac.getRoleById.mockRejectedValue(new Error('connection lost'));

    await expect(seedOperatorSso(deps, mappingsEnv({ 'idp-admins': 'admin' }))).rejects.toThrow('connection lost');
    expect(roleMappings.upsert).not.toHaveBeenCalled();
  });

  it('prefers the role of the organization over a system role with the same slug', async () => {
    const roles = [roleFixture('admin'), roleFixture('admin', { id: 'role-org-admin', organizationId: ORG_ID })];
    const { deps, roleMappings } = build({ existing: rowFixture(), roles });
    await seedOperatorSso(deps, mappingsEnv({ 'idp-admins': 'admin' }));
    expect(roleMappings.upsert).toHaveBeenCalledWith(PROVIDER_ID, 'idp-admins', 'role-org-admin', LOCK_TX);
  });

  it('writes nothing and takes no lock for a mapping that already points at the role', async () => {
    const { deps, roleMappings, rbac } = build({
      existing: rowFixture(),
      roles: [roleFixture('admin')],
      mappings: [{ externalValue: 'idp-admins', internalRoleId: 'role-admin' }],
    });
    const result = await seedOperatorSso(deps, mappingsEnv({ 'idp-admins': 'admin' }));
    expect(roleMappings.upsert).not.toHaveBeenCalled();
    expect(rbac.withOwnerLock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ mappingsWritten: [], mappingsSkipped: [] });
  });

  it('skips an unknown slug with a warning and still writes the others', async () => {
    const { deps, roleMappings, logger } = build({ existing: rowFixture(), roles: [roleFixture('member')] });
    const result = await seedOperatorSso(deps, mappingsEnv({ 'idp-ghosts': 'ghost', 'idp-staff': 'member' }));

    expect(roleMappings.upsert).toHaveBeenCalledTimes(1);
    expect(roleMappings.upsert).toHaveBeenCalledWith(PROVIDER_ID, 'idp-staff', 'role-member', LOCK_TX);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('no role with slug "ghost"'));
    expect(result).toMatchObject({ mappingsWritten: ['idp-staff'], mappingsSkipped: ['idp-ghosts'] });
  });

  it('creates no role for a mapped slug that is missing, and writes the mapping at a later run once an admin made the role', async () => {
    const env = mappingsEnv({ 'hydraos.operator': 'operator', 'idp-staff-eng': 'staff-eng' });

    const before = build({ existing: rowFixture(), roles: [roleFixture('operator')] });
    const skipped = await seedOperatorSso(before.deps, env);
    expect(before.roleMappings.upsert).toHaveBeenCalledTimes(1);
    expect(before.roleMappings.upsert).toHaveBeenCalledWith(PROVIDER_ID, 'hydraos.operator', 'role-operator', LOCK_TX);
    expect(before.logger.warn).toHaveBeenCalledWith(expect.stringContaining('no role with slug "staff-eng"'));
    expect(skipped).toMatchObject({
      mappingsWritten: ['hydraos.operator'],
      mappingsSkipped: ['idp-staff-eng'],
    });

    const handMade = roleFixture('staff-eng', { id: 'role-org-staff-eng', organizationId: ORG_ID });
    const after = build({
      existing: rowFixture(),
      roles: [roleFixture('operator'), handMade],
      mappings: [{ externalValue: 'hydraos.operator', internalRoleId: 'role-operator' }],
    });
    const written = await seedOperatorSso(after.deps, env);
    expect(after.roleMappings.upsert).toHaveBeenCalledTimes(1);
    expect(after.roleMappings.upsert).toHaveBeenCalledWith(PROVIDER_ID, 'idp-staff-eng', 'role-org-staff-eng', LOCK_TX);
    expect(written).toMatchObject({ mappingsWritten: ['idp-staff-eng'], mappingsSkipped: [] });
  });

  it('skips an owner-capable role with a warning', async () => {
    const { deps, roleMappings, logger } = build({
      existing: rowFixture(),
      roles: [roleFixture('owner', { isOwnerCapable: true })],
    });
    const result = await seedOperatorSso(deps, mappingsEnv({ 'idp-owners': 'owner' }));

    expect(roleMappings.upsert).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('owner-capable'));
    expect(result).toMatchObject({ mappingsWritten: [], mappingsSkipped: ['idp-owners'] });
  });

  it('maps claim values to the admin, operator and reader system roles of the real catalog with no actor', async () => {
    const systemRoles = MAIN_APP_SYSTEM_ROLES.map((definition) => ({
      id: `role-${definition.slug}`,
      slug: definition.slug,
      name: definition.name,
      isSystem: true,
      organizationId: null,
      archivedAt: null,
      rolePermissions: definition.permissions.map((key) => {
        const [resource, action] = key.split(':');
        return { permission: { resource, action } };
      }),
    }));
    const findRole = vi.fn(({ where }: { where: { id: string } }) =>
      Promise.resolve(systemRoles.find((role) => role.id === where.id) ?? null),
    );
    const lockTx = { $executeRaw: vi.fn().mockResolvedValue(1), organizationMemberRole: { findUnique: findRole } };
    const rbacPrisma = {
      $transaction: vi.fn((action: (tx: typeof lockTx) => Promise<unknown>) => action(lockTx)),
      organizationMemberRole: { findMany: vi.fn().mockResolvedValue(systemRoles) },
    };
    const { deps, roleMappings } = build({ existing: rowFixture() });
    const rbac = new RbacService(rbacPrisma as never, {
      permissions: MAIN_APP_PERMISSIONS,
      systemRoles: MAIN_APP_SYSTEM_ROLES,
    });

    const result = await seedOperatorSso(
      { ...deps, rbac },
      mappingsEnv({
        'hydraos.admin': 'admin',
        'hydraos.operator': 'operator',
        'hydraos.reader': 'reader',
        'hydraos.owner': 'owner',
      }),
    );

    expect(roleMappings.upsert).toHaveBeenCalledTimes(3);
    expect(roleMappings.upsert).toHaveBeenCalledWith(PROVIDER_ID, 'hydraos.admin', 'role-admin', lockTx);
    expect(roleMappings.upsert).toHaveBeenCalledWith(PROVIDER_ID, 'hydraos.operator', 'role-operator', lockTx);
    expect(roleMappings.upsert).toHaveBeenCalledWith(PROVIDER_ID, 'hydraos.reader', 'role-reader', lockTx);
    expect(lockTx.$executeRaw).toHaveBeenCalledTimes(3);
    expect(findRole).toHaveBeenCalledTimes(3);
    expect(lockTx.$executeRaw).toHaveBeenCalledWith(expect.anything(), expect.stringContaining(ORG_ID));
    expect(result).toMatchObject({ mappingsSkipped: ['hydraos.owner'] });
  });

  it('leaves a mapping that another replica wrote at the same time and writes the others', async () => {
    const { deps, roleMappings, rbac, logger } = build({
      existing: rowFixture(),
      roles: [roleFixture('admin'), roleFixture('reader')],
    });
    roleMappings.upsert.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' }),
    );

    const result = await seedOperatorSso(deps, mappingsEnv({ 'idp-admins': 'admin', 'idp-readers': 'reader' }));

    expect(roleMappings.upsert).toHaveBeenCalledTimes(2);
    expect(rbac.withOwnerLock).toHaveBeenCalledTimes(2);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(result).toMatchObject({ mappingsWritten: ['idp-readers'], mappingsSkipped: [] });
  });

  it('fails when a mapping write breaks another database constraint', async () => {
    const { deps, roleMappings } = build({ existing: rowFixture(), roles: [roleFixture('admin')] });
    roleMappings.upsert.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Foreign key constraint failed', {
        code: 'P2003',
        clientVersion: 'test',
      }),
    );

    await expect(seedOperatorSso(deps, mappingsEnv({ 'idp-admins': 'admin' }))).rejects.toThrow(
      'Foreign key constraint failed',
    );
  });

  it('rewrites a mapping that points at another role', async () => {
    const { deps, roleMappings } = build({
      existing: rowFixture(),
      roles: [roleFixture('admin')],
      mappings: [{ externalValue: 'idp-admins', internalRoleId: 'role-retired' }],
    });

    const result = await seedOperatorSso(deps, mappingsEnv({ 'idp-admins': 'admin' }));

    expect(roleMappings.upsert).toHaveBeenCalledWith(PROVIDER_ID, 'idp-admins', 'role-admin', LOCK_TX);
    expect(result).toMatchObject({ mappingsWritten: ['idp-admins'] });
  });

  it('logs the role id and the kind of role of each written mapping, and of no other', async () => {
    const roles = [
      roleFixture('admin'),
      roleFixture('admin', { id: 'role-org-admin', organizationId: ORG_ID }),
      roleFixture('operator'),
      roleFixture('reader'),
    ];
    const { deps, logger } = build({
      existing: rowFixture(),
      roles,
      mappings: [{ externalValue: 'idp-readers', internalRoleId: 'role-reader' }],
    });

    await seedOperatorSso(
      deps,
      mappingsEnv({ 'idp-admins': 'admin', 'idp-operators': 'operator', 'idp-readers': 'reader' }),
    );

    expect(logger.log).toHaveBeenCalledWith(
      expect.stringContaining(
        'mappingsWritten=[idp-admins,idp-operators] mappingsSkipped=[]' +
          ' mappingRoles=[idp-admins=role-org-admin(organization),idp-operators=role-operator(system)]',
      ),
    );
  });

  it('fails when a mapping write fails for another reason', async () => {
    const { deps, roleMappings } = build({ existing: rowFixture(), roles: [roleFixture('admin')] });
    roleMappings.upsert.mockRejectedValueOnce(new Error('connection lost'));

    await expect(seedOperatorSso(deps, mappingsEnv({ 'idp-admins': 'admin' }))).rejects.toThrow('connection lost');
  });

  it('names the mappings that it wrote before a later write fails', async () => {
    const { deps, roleMappings, logger } = build({
      existing: rowFixture(),
      roles: [roleFixture('admin'), roleFixture('reader')],
    });
    roleMappings.upsert.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('connection lost'));

    await expect(
      seedOperatorSso(deps, mappingsEnv({ 'idp-admins': 'admin', 'idp-readers': 'reader' })),
    ).rejects.toThrow('connection lost');

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      `Operator SSO role mappings of provider ${PROVIDER_ID} not all written:` +
        ' mappingsWritten=[idp-admins] mappingsSkipped=[] mappingRoles=[idp-admins=role-admin(system)]',
    );
  });

  it('removes no mapping that the environment does not name', async () => {
    const { deps, roleMappings } = build({
      existing: rowFixture(),
      roles: [roleFixture('admin')],
      mappings: [{ externalValue: 'hand-made', internalRoleId: 'role-admin' }],
    });
    await seedOperatorSso(deps, envFixture());
    expect(roleMappings.delete).not.toHaveBeenCalled();
    expect(roleMappings.upsert).not.toHaveBeenCalled();
  });
});

describe('seedOperatorSso with role mappings and no issuer', () => {
  const HUB_ROLE_KEYS = { 'hydraos.admin': 'admin', 'hydraos.operator': 'operator', 'hydraos.reader': 'reader' };
  const mappingsOnlyEnv = (mappings: Record<string, string> = HUB_ROLE_KEYS): NodeJS.ProcessEnv => ({
    HYDRAOS_OPERATOR_ORG_ID: ORG_ID,
    HYDRAOS_BOOTSTRAP_SSO_ROLE_MAPPINGS: JSON.stringify(mappings),
  });
  const hubRoles = [roleFixture('admin'), roleFixture('operator'), roleFixture('reader')];

  it('writes the mappings for the provider that exists and leaves the provider as it is', async () => {
    const existing = rowFixture({ issuer: 'https://managed-elsewhere.example', required: true });
    const { deps, repo, discover, roleMappings, logger } = build({ existing, roles: hubRoles });

    const result = await seedOperatorSso(deps, mappingsOnlyEnv());

    expect(repo.findByProviderId).toHaveBeenCalledWith(PROVIDER_ID);
    expect(roleMappings.upsert).toHaveBeenCalledTimes(3);
    expect(roleMappings.upsert).toHaveBeenCalledWith(PROVIDER_ID, 'hydraos.admin', 'role-admin', LOCK_TX);
    expect(roleMappings.upsert).toHaveBeenCalledWith(PROVIDER_ID, 'hydraos.operator', 'role-operator', LOCK_TX);
    expect(roleMappings.upsert).toHaveBeenCalledWith(PROVIDER_ID, 'hydraos.reader', 'role-reader', LOCK_TX);
    expectNoProviderWrite(repo);
    expect(discover).not.toHaveBeenCalled();
    expect(result).toEqual({
      status: 'mappings-only',
      providerId: PROVIDER_ID,
      mappingsWritten: ['hydraos.admin', 'hydraos.operator', 'hydraos.reader'],
      mappingsSkipped: [],
    });
    expect(logger.log).toHaveBeenCalledWith(
      expect.stringContaining(
        'mappingsWritten=[hydraos.admin,hydraos.operator,hydraos.reader] mappingsSkipped=[]' +
          ' mappingRoles=[hydraos.admin=role-admin(system),hydraos.operator=role-operator(system),hydraos.reader=role-reader(system)]',
      ),
    );
  });

  it('writes nothing and logs one warning when the provider does not exist', async () => {
    const { deps, repo, discover, roleMappings, rbac, logger } = build({ roles: hubRoles });

    const result = await seedOperatorSso(deps, mappingsOnlyEnv());

    expect(result).toEqual({ status: 'provider-missing', providerId: PROVIDER_ID });
    expect(roleMappings.upsert).not.toHaveBeenCalled();
    expect(rbac.listOrganizationRoles).not.toHaveBeenCalled();
    expectNoProviderWrite(repo);
    expect(discover).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(`provider ${PROVIDER_ID} does not exist`));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('next start'));
  });

  it('writes nothing when each mapping already points at its role', async () => {
    const { deps, repo, roleMappings } = build({
      existing: rowFixture(),
      roles: hubRoles,
      mappings: [
        { externalValue: 'hydraos.admin', internalRoleId: 'role-admin' },
        { externalValue: 'hydraos.operator', internalRoleId: 'role-operator' },
        { externalValue: 'hydraos.reader', internalRoleId: 'role-reader' },
      ],
    });

    const result = await seedOperatorSso(deps, mappingsOnlyEnv());

    expect(roleMappings.upsert).not.toHaveBeenCalled();
    expect(roleMappings.delete).not.toHaveBeenCalled();
    expectNoProviderWrite(repo);
    expect(result).toMatchObject({ status: 'mappings-only', mappingsWritten: [], mappingsSkipped: [] });
  });

  it('skips an owner-capable role with a warning', async () => {
    const { deps, roleMappings, logger } = build({
      existing: rowFixture(),
      roles: [...hubRoles, roleFixture('owner', { isOwnerCapable: true })],
    });

    const result = await seedOperatorSso(deps, mappingsOnlyEnv({ ...HUB_ROLE_KEYS, 'hydraos.owner': 'owner' }));

    expect(roleMappings.upsert).toHaveBeenCalledTimes(3);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('owner-capable'));
    expect(result).toMatchObject({ mappingsSkipped: ['hydraos.owner'] });
  });

  it('reads no provider value of the environment', async () => {
    const existing = rowFixture({ rolesClaimName: 'groups' });
    const { deps, repo } = build({ existing, roles: hubRoles });

    await seedOperatorSso(deps, {
      ...mappingsOnlyEnv(),
      HYDRAOS_BOOTSTRAP_SSO_CLIENT_ID: 'other-client',
      HYDRAOS_BOOTSTRAP_SSO_DOMAIN: 'other.example',
      HYDRAOS_BOOTSTRAP_SSO_ROLES_CLAIM: 'other_claim',
      HYDRAOS_BOOTSTRAP_SSO_EXACT_DOMAIN: 'true',
      HYDRAOS_BOOTSTRAP_SSO_DEFAULT_ROLE: 'operator',
    });

    expectNoProviderWrite(repo);
  });
});

describe('seedOperatorSso provider options', () => {
  const optionsEnv = (overrides: Record<string, string | undefined> = {}) =>
    envFixture({
      HYDRAOS_BOOTSTRAP_SSO_EXACT_DOMAIN: 'true',
      HYDRAOS_BOOTSTRAP_SSO_DEFAULT_ROLE: 'pending-approval',
      ...overrides,
    });
  const pendingRole = () => [roleFixture('pending-approval', { organizationId: ORG_ID })];

  it('writes no option at create when both variables are unset', async () => {
    const { deps, repo, rbac } = build();
    await seedOperatorSso(deps, envFixture());

    const created = repo.create.mock.calls[0][0];
    expect(created).not.toHaveProperty('exactDomain');
    expect(created).not.toHaveProperty('defaultRoleId');
    expect(rbac.listOrganizationRoles).not.toHaveBeenCalled();
  });

  it('keeps the stored options when both variables are unset', async () => {
    const { deps, repo, logger } = build({ existing: rowFixture({ exactDomain: true, defaultRoleId: 'role-x' }) });

    await expect(seedOperatorSso(deps, envFixture())).resolves.toMatchObject({ status: 'unchanged' });

    expectNoProviderWrite(repo);
    expect(logger.log.mock.calls[0][0]).not.toContain('exactDomain=');
    expect(logger.log.mock.calls[0][0]).not.toContain('defaultRole=');
  });

  it('stores both options at create', async () => {
    const { deps, repo } = build({ roles: pendingRole() });
    await seedOperatorSso(deps, optionsEnv());

    expect(repo.create.mock.calls[0][0]).toMatchObject({ exactDomain: true, defaultRoleId: 'role-pending-approval' });
  });

  it('passes both options with a config change', async () => {
    const { deps, repo } = build({ existing: rowFixture(), roles: pendingRole() });
    const result = await seedOperatorSso(deps, optionsEnv({ HYDRAOS_BOOTSTRAP_SSO_CLIENT_ID: 'client-2' }));

    expect(result).toMatchObject({ status: 'updated' });
    expect(repo.updateIfUnchanged).toHaveBeenCalledTimes(1);
    const write = repo.updateIfUnchanged.mock.calls[0][1];
    expect(write).toMatchObject({ exactDomain: true, defaultRoleId: 'role-pending-approval' });
    expect(JSON.parse(write.oidcConfig ?? '').clientId).toBe('client-2');
  });

  it('writes only the options, on the row that it read, when only an option differs', async () => {
    const existing = rowFixture();
    const { deps, repo, discover } = build({ existing, roles: pendingRole() });
    const result = await seedOperatorSso(deps, optionsEnv());

    expect(result).toMatchObject({ status: 'updated', domainVerified: false });
    expect(repo.updateIfUnchanged).toHaveBeenCalledTimes(1);
    expect(repo.updateIfUnchanged).toHaveBeenCalledWith(existing, {
      exactDomain: true,
      defaultRoleId: 'role-pending-approval',
    });
    expect(repo.update).not.toHaveBeenCalled();
    expect(repo.updateAndUnlinkAccountsIfUnchanged).not.toHaveBeenCalled();
    expect(repo.markDomainVerified).not.toHaveBeenCalled();
    expect(discover).not.toHaveBeenCalled();
  });

  it('writes only the option whose variable is set', async () => {
    const existing = rowFixture({ defaultRoleId: 'role-x' });
    const { deps, repo } = build({ existing });
    await seedOperatorSso(deps, envFixture({ HYDRAOS_BOOTSTRAP_SSO_EXACT_DOMAIN: 'true' }));

    expect(repo.updateIfUnchanged).toHaveBeenCalledTimes(1);
    expect(repo.updateIfUnchanged).toHaveBeenCalledWith(existing, { exactDomain: true });
  });

  it('turns the exact domain match off when the variable is false', async () => {
    const existing = rowFixture({ exactDomain: true });
    const { deps, repo } = build({ existing });
    await seedOperatorSso(deps, envFixture({ HYDRAOS_BOOTSTRAP_SSO_EXACT_DOMAIN: 'false' }));

    expect(repo.updateIfUnchanged).toHaveBeenCalledWith(existing, { exactDomain: false });
  });

  it('stops before a provider write when the default role is owner-capable', async () => {
    const { deps, repo } = build({ roles: [roleFixture('owner', { isOwnerCapable: true })] });

    await expect(seedOperatorSso(deps, optionsEnv({ HYDRAOS_BOOTSTRAP_SSO_DEFAULT_ROLE: 'owner' }))).rejects.toThrow(
      'HYDRAOS_BOOTSTRAP_SSO_DEFAULT_ROLE "owner" is owner-capable; SSO cannot give it by default',
    );

    expect(repo.findByProviderId).not.toHaveBeenCalled();
    expectNoProviderWrite(repo);
  });

  it('stops before a provider write when no role has the slug', async () => {
    const { deps, repo } = build({ existing: rowFixture({ issuer: 'https://old-idp.example.com' }), roles: [] });

    await expect(seedOperatorSso(deps, optionsEnv())).rejects.toThrow(
      'HYDRAOS_BOOTSTRAP_SSO_DEFAULT_ROLE "pending-approval" is not a role of the operator organization',
    );

    expect(repo.findByProviderId).not.toHaveBeenCalled();
    expectNoProviderWrite(repo);
  });

  it('prefers a role of the organization over a system role with the same slug', async () => {
    const { deps, repo } = build({
      roles: [roleFixture('reader'), roleFixture('reader', { id: 'role-org-reader', organizationId: ORG_ID })],
    });
    await seedOperatorSso(deps, optionsEnv({ HYDRAOS_BOOTSTRAP_SSO_DEFAULT_ROLE: 'reader' }));

    expect(repo.create.mock.calls[0][0]).toMatchObject({ defaultRoleId: 'role-org-reader' });
  });

  it('rejects an exact domain value that is not true or false', () => {
    expect(() => parseOperatorSsoEnv(envFixture({ HYDRAOS_BOOTSTRAP_SSO_EXACT_DOMAIN: 'yes' }))).toThrow(
      'HYDRAOS_BOOTSTRAP_SSO_EXACT_DOMAIN',
    );
  });

  it('treats an empty option value as unset', () => {
    const config = parseOperatorSsoEnv(
      envFixture({ HYDRAOS_BOOTSTRAP_SSO_EXACT_DOMAIN: '', HYDRAOS_BOOTSTRAP_SSO_DEFAULT_ROLE: ' ' }),
    );

    expect(config).toMatchObject({ exactDomain: undefined, defaultRoleSlug: undefined });
  });

  it('writes nothing on a second run with both options set', async () => {
    const { deps, repo } = build({
      existing: rowFixture({ exactDomain: true, defaultRoleId: 'role-pending-approval' }),
      roles: pendingRole(),
    });

    await expect(seedOperatorSso(deps, optionsEnv())).resolves.toMatchObject({ status: 'unchanged' });

    expectNoProviderWrite(repo);
  });

  it('names the options in the log line', async () => {
    const { deps, logger } = build({ roles: pendingRole() });
    await seedOperatorSso(deps, optionsEnv());

    const line = logger.log.mock.calls[0][0];
    expect(line).toContain('exactDomain=true');
    expect(line).toContain('defaultRole=pending-approval');
    expect(line).not.toContain('secret-1');
  });

  it('logs kept for the option whose variable is unset', async () => {
    const { deps, logger } = build();
    await seedOperatorSso(deps, envFixture({ HYDRAOS_BOOTSTRAP_SSO_EXACT_DOMAIN: 'false' }));

    expect(logger.log.mock.calls[0][0]).toContain('domainVerified=true exactDomain=false defaultRole=kept ');
  });
});
