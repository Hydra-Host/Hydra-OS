import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { DiscoveryError } from '@better-auth/sso';
import { resolveEffectiveApiKeyPermissions } from '@repo/auth';
import { RbacResolverService, RbacService, type RbacConfig } from '@repo/auth/rbac';
import { Prisma } from '@repo/database';
import { decryptSsoClientSecret, ENTRA_MULTI_TENANT_ISSUER_MESSAGE, isEncryptedSsoClientSecret } from '@repo/sso';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthType } from '../../../auth/identity-context';
import { SsoEgressUnavailableError } from '../../../auth/sso-egress/sso-egress-unavailable.error';
import type { ContextService } from '../../../common/context/context.service';
import { ThrottlerException } from '../../../common/errors/throttler.exception';
import { MAIN_APP_PERMISSIONS, MAIN_APP_SYSTEM_ROLES } from '../../../permissions/permissions.constants';
import { operatorSsoMappingsFromEnv } from '../operator-sso-seed';
import type { OrganizationSsoRepository, SsoProviderCreate, SsoProviderWrite } from '../organization-sso.repository';
import { ssoProviderIdForOrganization, storedConfigForwardsClaim } from '../organization-sso-provider.writer';
import { OrganizationSsoService } from '../organization-sso.service';
import type { SsoClaimRefusal } from '../sso-claim-rules';
import { SsoDomainTxtLookupError } from '../sso-domain-txt-resolver';

const ORG_ID = 'org-1';
const PROVIDER_ID = ssoProviderIdForOrganization(ORG_ID);
const TEST_PEPPER = 'test-better-auth-secret-at-least-32-chars-long';

// getSsoSecretPepper() reads BETTER_AUTH_SECRET directly from process.env; stubbed file-wide since
// every build() constructs a real OrganizationSsoService.
beforeEach(() => {
  vi.stubEnv('BETTER_AUTH_SECRET', TEST_PEPPER);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const rowFixture = (overrides: Record<string, unknown> = {}) => ({
  id: 'row-1',
  issuer: 'https://idp.example.com',
  domain: 'example.com',
  oidcConfig: JSON.stringify({
    issuer: 'https://idp.example.com',
    clientId: 'client-1',
    clientSecret: 'secret-1',
    discoveryEndpoint: 'https://idp.example.com/.well-known/openid-configuration',
  }),
  samlConfig: null,
  providerId: PROVIDER_ID,
  userId: 'u1',
  organizationId: ORG_ID,
  enabled: true,
  required: false,
  exactDomain: false,
  defaultRoleId: null,
  strict: false,
  breakGlassUserId: null,
  demoteOnMissingClaim: false,
  domainVerificationToken: 'tok-1',
  domainVerifiedAt: new Date('2026-01-01'),
  domainSupersededAt: null,
  rolesClaimName: null,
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

type BreakGlassCandidate = NonNullable<
  Awaited<ReturnType<OrganizationSsoRepository['findBreakGlassCandidate']>>
>;

const OWNER_CAPABLE_ROLE_PERMISSIONS = new Set(['organization:manage-owners']);

function build(
  opts: {
    permitted?: boolean;
    existing?: unknown;
    txtRecords?: string[][];
    txtError?: Error;
    registerError?: Error;
    discoveryError?: Error;
    claimRefusal?: SsoClaimRefusal;
    apiKeyAuth?: boolean;
    actorOwnerCapable?: boolean;
    actorPermissions?: readonly string[] | ReadonlySet<string>;
    rbacService?: RbacService;
    providers?: unknown[];
    mappings?: unknown[];
    mappingRow?: unknown;
    role?: { id: string; isOwnerCapable: boolean };
    rolesById?: Record<string, { isOwnerCapable?: boolean; name?: string } | 'not-found'>;
    seededRoleMappings?: ReturnType<typeof operatorSsoMappingsFromEnv>;
    organizationRoles?: { id: string; slug: string; organizationId: string | null; isOwnerCapable: boolean }[];
    assignable?: boolean;
    realRbacResolver?: RbacResolverService;
    breakGlassCandidate?: BreakGlassCandidate | null;
  } = {},
) {
  const repo = {
    findByProviderId: vi.fn().mockResolvedValue(opts.existing ?? null),
    findAllVerified: vi.fn().mockResolvedValue(opts.providers ?? []),
    markDomainVerified: vi.fn().mockResolvedValue(1),
    update: vi.fn((_providerId: string, data: SsoProviderWrite) => {
      const base = opts.existing ?? rowFixture({ domainVerifiedAt: null });
      return Promise.resolve({ ...(base as Record<string, unknown>), ...data });
    }),
    updateIfUnchanged: vi.fn(
      (read: unknown, data: SsoProviderWrite): Promise<Record<string, unknown> | null> =>
        Promise.resolve({ ...(read as Record<string, unknown>), ...data }),
    ),
    updateAndUnlinkAccountsIfUnchanged: vi.fn(
      (read: unknown, data: SsoProviderWrite): Promise<Record<string, unknown> | null> =>
        Promise.resolve({ ...(read as Record<string, unknown>), ...data }),
    ),
    scopeRegistered: vi.fn(
      (_id: string, data: SsoProviderWrite): Promise<Record<string, unknown> | null> =>
        Promise.resolve({ ...rowFixture({ domainVerifiedAt: null }), ...data }),
    ),
    create: vi.fn((data: SsoProviderCreate) => Promise.resolve({ ...rowFixture({ domainVerifiedAt: null }), ...data })),
    delete: vi.fn().mockResolvedValue(rowFixture()),
    findBreakGlassCandidate: vi.fn().mockResolvedValue(opts.breakGlassCandidate ?? null),
    deleteWithLinkedAccountsIfUnchanged: vi.fn((read: unknown): Promise<unknown> => Promise.resolve(read)),
  };
  const actorPermissions: ReadonlySet<string> = new Set(opts.actorPermissions ?? ['organization:configure-sso']);
  const holds = (resource: string, action: string) =>
    opts.permitted !== false && (opts.actorPermissions === undefined || actorPermissions.has(`${resource}:${action}`));
  const ctx = {
    organizationId: ORG_ID,
    identity: opts.apiKeyAuth
      ? { authType: AuthType.ApiKey, user: { id: 'api-key-user' }, permissions: actorPermissions }
      : { authType: AuthType.Session, permissions: actorPermissions },
    permissions: actorPermissions,
    hasPermission: vi.fn(holds),
    requirePermission: vi.fn((resource: string, action: string) => {
      if (!holds(resource, action)) throw new ForbiddenException('missing permission');
      return 'allowed-intent';
    }),
    pushIntent: vi.fn(),
    finalizeIntents: vi.fn(),
    userId: 'u1',
    requestId: 'req-1',
    actorFields: () => ({ actorType: 'UI', actorId: 'u1', actorLabel: 'a@example.com' }),
    requestFields: () => ({}),
    buildAuditPayload: vi.fn(() => ({ triggeredBy: 'u1', triggeredByEmail: 'a@example.com', organizationId: ORG_ID })),
  } as unknown as ContextService;
  const discoveryBudget = { consume: vi.fn().mockResolvedValue(undefined), recordFailure: vi.fn().mockResolvedValue(undefined) };
  const writeThrottle = { consume: vi.fn().mockResolvedValue(undefined) };
  const eventLog = { recordBestEffort: vi.fn().mockResolvedValue(undefined) };
  const claimRules = {
    refusalFor: vi.fn().mockResolvedValue(opts.claimRefusal ?? null),
    verifiedHolderElsewhere: vi.fn().mockResolvedValue(null),
  };
  const registerSSOProvider = opts.registerError
    ? vi.fn().mockRejectedValue(opts.registerError)
    : vi.fn().mockResolvedValue(rowFixture());
  const authClient = { api: { registerSSOProvider } };
  const discover = opts.discoveryError
    ? vi.fn().mockRejectedValue(opts.discoveryError)
    : vi.fn((issuer: string) => Promise.resolve(discoveredFor(issuer)));
  const resolveTxt = opts.txtError
    ? vi.fn().mockRejectedValue(opts.txtError)
    : vi.fn().mockResolvedValue(opts.txtRecords ?? []);
  const logger = { log: vi.fn(), error: vi.fn(), warn: vi.fn() };
  const roleMappings = {
    findAllForProvider: vi.fn().mockResolvedValue(opts.mappings ?? []),
    findByIdForProvider: vi.fn().mockResolvedValue(opts.mappingRow ?? null),
    findByExternalValue: vi.fn().mockResolvedValue(null),
    upsert: vi.fn().mockImplementation((_providerId: string, externalValue: string, internalRoleId: string) =>
      Promise.resolve({
        id: 'mapping-1',
        externalValue,
        internalRoleId,
        internalRole: { name: 'Billing Manager' },
        createdAt: new Date('2026-01-01'),
        updatedAt: new Date('2026-01-02'),
      }),
    ),
    delete: vi.fn().mockResolvedValue(undefined),
  };
  const rbac = {
    getRoleById: vi.fn().mockImplementation(async (roleId: string) => {
      if (opts.rolesById) {
        const fixture = opts.rolesById[roleId];
        if (fixture === 'not-found' || fixture === undefined) throw new NotFoundException('Role not found');
        return { id: roleId, name: fixture.name ?? roleId, isOwnerCapable: fixture.isOwnerCapable ?? false };
      }
      return opts.role ?? { id: roleId, isOwnerCapable: false };
    }),
    isOwnerCapable: vi.fn(
      (permissions: Iterable<string>) =>
        permissions === OWNER_CAPABLE_ROLE_PERMISSIONS ||
        (permissions === actorPermissions && (opts.actorOwnerCapable ?? false)),
    ),
    listOrganizationRoles: vi.fn().mockResolvedValue(opts.organizationRoles ?? []),
    withOwnerLock: vi.fn((_organizationId: string, action: (tx: unknown) => unknown) => action(LOCK_TX)),
    assertRoleAssignableBy: vi.fn(() => {
      if (opts.assignable === false) {
        throw new ForbiddenException('Cannot grant permissions you do not hold: device:write');
      }
    }),
    canAssignRoleBy: vi.fn(() => opts.assignable ?? true),
    userIsBanned: vi.fn((user: { banned: boolean | null }) => user.banned === true),
  };
  const rbacResolver = {
    resolveEffectivePermissions: vi.fn((roleId: string): Promise<Set<string>> => {
      const fixture = opts.rolesById?.[roleId];
      const ownerCapable = fixture !== undefined && fixture !== 'not-found' && fixture.isOwnerCapable === true;
      return Promise.resolve(ownerCapable ? OWNER_CAPABLE_ROLE_PERMISSIONS : new Set<string>());
    }),
  };
  const service = new OrganizationSsoService(
    repo as never,
    ctx,
    authClient as never,
    discover,
    { resolveTxt },
    logger as never,
    roleMappings as never,
    (opts.rbacService ?? rbac) as never,
    opts.seededRoleMappings ?? null,
    opts.realRbacResolver ?? rbacResolver,
    discoveryBudget as never,
    eventLog as never,
    claimRules as never,
    writeThrottle as never,
  );
  return {
    service,
    repo,
    ctx,
    logger,
    registerSSOProvider,
    discover,
    resolveTxt,
    roleMappings,
    rbac,
    rbacResolver,
    discoveryBudget,
    writeThrottle,
    eventLog,
    claimRules,
  };
}

const LOCK_TX = { transaction: 'role-lock' };

type BuiltLogger = ReturnType<typeof build>['logger'];

const everyLogLine = (logger: BuiltLogger): string[] =>
  [...logger.log.mock.calls, ...logger.warn.mock.calls, ...logger.error.mock.calls].map(([message]) =>
    String(message),
  );

const auditLine = (logger: BuiltLogger): string => {
  const lines = logger.log.mock.calls.map(([message]) => String(message));
  expect(lines).toHaveLength(1);
  return lines[0];
};

const changedFieldsOf = (line: string): string[] | undefined => / changed=(\S+) /.exec(line)?.[1].split(',');

const upsertDto = (overrides: Record<string, unknown> = {}) => ({
  issuer: 'https://idp.example.com',
  domain: 'example.com',
  clientId: 'client-1',
  clientSecret: 'secret-1',
  ...overrides,
});

describe('permission gate', () => {
  it('rejects getProvider without configure-sso', async () => {
    const { service, repo } = build({ permitted: false });
    await expect(service.getProvider()).rejects.toBeInstanceOf(ForbiddenException);
    expect(repo.findByProviderId).not.toHaveBeenCalled();
  });

  it('rejects upsertProvider without configure-sso', async () => {
    const { service, repo, registerSSOProvider } = build({ permitted: false });
    await expect(service.upsertProvider({}, upsertDto())).rejects.toBeInstanceOf(ForbiddenException);
    expect(repo.scopeRegistered).not.toHaveBeenCalled();
    expect(registerSSOProvider).not.toHaveBeenCalled();
  });

  it('rejects deleteProvider without configure-sso', async () => {
    const { service, repo } = build({ permitted: false });
    await expect(service.deleteProvider()).rejects.toBeInstanceOf(ForbiddenException);
    expect(repo.deleteWithLinkedAccountsIfUnchanged).not.toHaveBeenCalled();
  });

  it('gates getProvider on organization:configure-sso without recording an intent for an allowed read', async () => {
    const { service, ctx } = build({ existing: rowFixture() });
    await service.getProvider();
    expect(ctx.hasPermission).toHaveBeenCalledWith('organization', 'configure-sso');
    expect(ctx.requirePermission).not.toHaveBeenCalled();
  });

  it('records the refusal of getProvider through requirePermission', async () => {
    const { service, ctx } = build({ permitted: false });
    await expect(service.getProvider()).rejects.toBeInstanceOf(ForbiddenException);
    expect(ctx.requirePermission).toHaveBeenCalledTimes(1);
    expect(ctx.requirePermission).toHaveBeenCalledWith('organization', 'configure-sso');
  });

  it('records no intent when getProvider answers 404', async () => {
    const { service, ctx } = build();
    await expect(service.getProvider()).rejects.toBeInstanceOf(NotFoundException);
    expect(ctx.requirePermission).not.toHaveBeenCalled();
  });
});

describe('checkSsoDomain', () => {
  it('returns true for an exact domain match on an enabled verified provider', async () => {
    const { service, repo } = build({ providers: [rowFixture()] });
    await expect(service.checkSsoDomain('user@example.com')).resolves.toEqual({ ssoAvailable: true });
    expect(repo.findAllVerified).toHaveBeenCalled();
  });

  it('returns false for a match on a disabled provider', async () => {
    const { service } = build({ providers: [rowFixture({ enabled: false })] });
    await expect(service.checkSsoDomain('user@example.com')).resolves.toEqual({ ssoAvailable: false });
  });

  it('returns false when no verified provider exists, however many unverified claims there are', async () => {
    const { service } = build({ providers: [] });
    await expect(service.checkSsoDomain('victim@example.com')).resolves.toEqual({ ssoAvailable: false });
  });

  it('only ever reads verified providers', async () => {
    const { service, repo } = build({ providers: [rowFixture()] });
    await service.checkSsoDomain('user@example.com');
    expect(repo.findAllVerified).toHaveBeenCalledTimes(1);
  });

  it('returns true for a subdomain of an enabled provider domain', async () => {
    const { service } = build({ providers: [rowFixture()] });
    await expect(service.checkSsoDomain('user@corp.example.com')).resolves.toEqual({ ssoAvailable: true });
  });

  it('answers for the longest matching verified domain', async () => {
    const parent = rowFixture({ providerId: 'org-parent', enabled: true });
    const child = rowFixture({ providerId: 'org-child', domain: 'eu.example.com', enabled: false });
    const { service } = build({ providers: [parent, child] });
    await expect(service.checkSsoDomain('user@eu.example.com')).resolves.toEqual({ ssoAvailable: false });
  });

  it('returns false for a subdomain of an exact provider', async () => {
    const { service } = build({ providers: [rowFixture({ exactDomain: true })] });
    await expect(service.checkSsoDomain('user@corp.example.com')).resolves.toEqual({ ssoAvailable: false });
    await expect(service.checkSsoDomain('user@example.com')).resolves.toEqual({ ssoAvailable: true });
  });

  it('skips an exact provider and answers for a parent provider that matches subdomains', async () => {
    const child = rowFixture({ providerId: 'org-child', domain: 'eu.example.com', exactDomain: true, enabled: false });
    const parent = rowFixture({ providerId: 'org-parent', enabled: true });
    const { service } = build({ providers: [child, parent] });
    await expect(service.checkSsoDomain('a@x.eu.example.com')).resolves.toEqual({ ssoAvailable: true });
  });

  it('returns false for a subdomain of a disabled provider domain', async () => {
    const { service } = build({ providers: [rowFixture({ enabled: false })] });
    await expect(service.checkSsoDomain('user@corp.example.com')).resolves.toEqual({ ssoAvailable: false });
  });

  it('returns false for an unknown domain', async () => {
    const { service } = build({ providers: [rowFixture()] });
    await expect(service.checkSsoDomain('user@gmail.com')).resolves.toEqual({ ssoAvailable: false });
  });

  it('does not treat a shared suffix without a label boundary as a match', async () => {
    const { service } = build({ providers: [rowFixture()] });
    await expect(service.checkSsoDomain('user@notexample.com')).resolves.toEqual({ ssoAvailable: false });
  });

  it('normalizes the email before matching', async () => {
    const { service } = build({ providers: [rowFixture()] });
    await expect(service.checkSsoDomain('  User@EXAMPLE.COM  ')).resolves.toEqual({ ssoAvailable: true });
  });

  it('returns false for a value without a domain part', async () => {
    const { service, repo } = build();
    await expect(service.checkSsoDomain('not-an-email')).resolves.toEqual({ ssoAvailable: false });
    expect(repo.findAllVerified).not.toHaveBeenCalled();
  });

  it('does not require a permission', async () => {
    const { service, ctx } = build();
    await service.checkSsoDomain('user@example.com');
    expect(ctx.requirePermission).not.toHaveBeenCalled();
  });
});

describe('upsertProvider domain guardrails', () => {
  it('rejects consumer email domains with 400', async () => {
    const { service, repo } = build();
    await expect(service.upsertProvider({}, upsertDto({ domain: 'gmail.com' }))).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(repo.scopeRegistered).not.toHaveBeenCalled();
  });

  it.each(['co.uk', 'com.au', 'github.io', 's3.amazonaws.com'])('rejects public suffix %s with 400', async (domain) => {
    const { service, repo, registerSSOProvider } = build();
    await expect(service.upsertProvider({}, upsertDto({ domain }))).rejects.toBeInstanceOf(BadRequestException);
    expect(registerSSOProvider).not.toHaveBeenCalled();
    expect(repo.scopeRegistered).not.toHaveBeenCalled();
  });

  it('allows a registrable domain under a multi-label public suffix', async () => {
    const { service, repo } = build({ existing: rowFixture() });
    await service.upsertProvider({}, upsertDto({ domain: 'acme.co.uk' }));
    expect(repo.updateAndUnlinkAccountsIfUnchanged.mock.calls[0][1].domain).toBe('acme.co.uk');
  });

  it('lets an organization claim a domain another organization already verified, as an unverified claim', async () => {
    const { service, repo } = build({ providers: [rowFixture({ providerId: 'org-other' })] });
    await expect(service.upsertProvider({}, upsertDto())).resolves.toMatchObject({
      domainVerification: { status: 'pending' },
    });
    expect(repo.scopeRegistered).toHaveBeenCalled();
  });

  it('allows re-configuring the same domain for the same organization', async () => {
    const { service } = build({ existing: rowFixture() });
    await expect(service.upsertProvider({}, upsertDto())).resolves.toMatchObject({ domain: 'example.com' });
  });

  it('normalizes the domain before checks', async () => {
    const { service, repo } = build({ existing: rowFixture() });
    await service.upsertProvider({}, upsertDto({ domain: '  Example.COM ' }));
    expect(repo.updateIfUnchanged.mock.calls[0][1]).toMatchObject({ enabled: true });
    expect(repo.updateAndUnlinkAccountsIfUnchanged).not.toHaveBeenCalled();
  });
});

describe('refused SSO claims', () => {
  it.each([
    ['reserved-domain', 'This domain cannot be used for organization SSO'],
    ['reserved-issuer', 'This issuer cannot be used for organization SSO'],
  ] as const)('refuses a save with a %s claim before discovery and writes nothing', async (claimRefusal, message) => {
    const { service, discover, registerSSOProvider, discoveryBudget, repo } = build({ claimRefusal });

    const error: unknown = await service.upsertProvider({}, upsertDto()).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as Error).message).toBe(message);
    expect(discoveryBudget.consume).not.toHaveBeenCalled();
    expect(discover).not.toHaveBeenCalled();
    expect(registerSSOProvider).not.toHaveBeenCalled();
    expect(repo.scopeRegistered).not.toHaveBeenCalled();
  });

  it('asks the rules with the normalized domain', async () => {
    const { service, claimRules } = build();
    await service.upsertProvider({}, upsertDto({ domain: ' Example.COM ' }));
    expect(claimRules.refusalFor).toHaveBeenCalledWith({
      organizationId: ORG_ID,
      domain: 'example.com',
      issuer: 'https://idp.example.com',
    });
  });

  it('saves a claim on a domain that another organization verified, and records it as contested', async () => {
    const { service, claimRules, eventLog, logger, registerSSOProvider } = build();
    claimRules.verifiedHolderElsewhere.mockResolvedValue('org-owner');

    await expect(service.upsertProvider({}, upsertDto())).resolves.toMatchObject({ enabled: false });

    expect(registerSSOProvider).toHaveBeenCalledTimes(1);
    expect(eventLog.recordBestEffort).toHaveBeenCalledWith(
      expect.objectContaining({
        actionKey: 'sso-provider.claim-contested',
        actorId: 'u1',
        metadata: { issuer: 'https://idp.example.com', domain: 'example.com' },
      }),
    );
    expect(logger.warn.mock.calls.map(([line]) => String(line))).toEqual([
      `SSO claim on a domain that another organization verified domain="example.com" holder=org-owner org=${ORG_ID} user=u1 requestId=req-1`,
    ]);
  });

  it('records no contested claim for a save that is refused or that fails discovery', async () => {
    const refused = build();
    refused.claimRules.verifiedHolderElsewhere.mockResolvedValue('org-owner');
    await expect(refused.service.upsertProvider({}, upsertDto({ enabled: true }))).rejects.toThrow(
      'Verify the domain before enabling or requiring SSO',
    );
    const failed = build({ discoveryError: new DiscoveryError('discovery_timeout', 'timed out') });
    failed.claimRules.verifiedHolderElsewhere.mockResolvedValue('org-owner');
    await expect(failed.service.upsertProvider({}, upsertDto())).rejects.toBeInstanceOf(BadRequestException);

    for (const { eventLog, claimRules } of [refused, failed]) {
      expect(claimRules.verifiedHolderElsewhere).not.toHaveBeenCalled();
      expect(eventLog.recordBestEffort).not.toHaveBeenCalledWith(
        expect.objectContaining({ actionKey: 'sso-provider.claim-contested' }),
      );
    }
  });

  it('passes a fault of the outbound guard on as a hub error, with no failed discovery on the organization', async () => {
    const { service, discoveryBudget, eventLog, logger, registerSSOProvider } = build({
      discoveryError: new SsoEgressUnavailableError(),
    });

    await expect(service.upsertProvider({}, upsertDto())).rejects.toBeInstanceOf(SsoEgressUnavailableError);

    expect(discoveryBudget.recordFailure).not.toHaveBeenCalled();
    expect(eventLog.recordBestEffort).not.toHaveBeenCalled();
    expect(everyLogLine(logger)).toEqual([]);
    expect(registerSSOProvider).not.toHaveBeenCalled();
  });

  it('looks for another holder only when the save brings a new domain', async () => {
    const { service, claimRules } = build({ existing: rowFixture() });
    await service.upsertProvider({}, upsertDto({ domain: rowFixture().domain }));
    expect(claimRules.verifiedHolderElsewhere).not.toHaveBeenCalled();
  });

  it('answers a connection test with the hub error on a fault of the outbound guard, and charges no failure', async () => {
    const { service, discoveryBudget, eventLog, logger } = build({
      existing: rowFixture(),
      discoveryError: new SsoEgressUnavailableError(),
    });

    await expect(service.testConnection()).rejects.toBeInstanceOf(SsoEgressUnavailableError);

    expect(discoveryBudget.recordFailure).not.toHaveBeenCalled();
    expect(eventLog.recordBestEffort).not.toHaveBeenCalled();
    expect(everyLogLine(logger)).toEqual([]);
  });

  it('refuses a connection test of a stored row that holds a reserved claim, and makes no request', async () => {
    const { service, discover, discoveryBudget } = build({ existing: rowFixture(), claimRefusal: 'reserved-issuer' });
    await expect(service.testConnection()).rejects.toBeInstanceOf(BadRequestException);
    expect(discoveryBudget.consume).not.toHaveBeenCalled();
    expect(discover).not.toHaveBeenCalled();
  });

  it('refuses a save of a stored row that holds a reserved claim, so the row cannot change and stay', async () => {
    const { service, repo } = build({ existing: rowFixture(), claimRefusal: 'reserved-domain' });
    await expect(service.upsertProvider({}, upsertDto({ domain: rowFixture().domain }))).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(repo.updateIfUnchanged).not.toHaveBeenCalled();
    expect(repo.updateAndUnlinkAccountsIfUnchanged).not.toHaveBeenCalled();
  });

  it('refuses the verification of a stored reserved claim and makes no DNS lookup', async () => {
    const { service, resolveTxt, repo } = build({
      existing: rowFixture({ domainVerifiedAt: null }),
      claimRefusal: 'reserved-domain',
    });
    await expect(service.verifyDomain()).rejects.toBeInstanceOf(BadRequestException);
    expect(resolveTxt).not.toHaveBeenCalled();
    expect(repo.markDomainVerified).not.toHaveBeenCalled();
  });

  it('records a refused claim in the log and in the event log with the actor, the reason and the claim', async () => {
    const { service, eventLog, logger } = build({ claimRefusal: 'reserved-issuer' });
    await expect(
      service.upsertProvider({}, upsertDto({ issuer: 'https://auth.operator.example/realms/x?y=1' })),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(eventLog.recordBestEffort).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: ORG_ID,
        actorId: 'u1',
        actionKey: 'sso-provider.claim-refused',
        outcome: 'FAILED',
        targetLabel: 'https://auth.operator.example',
        metadata: { issuer: 'https://auth.operator.example', reason: 'reserved-issuer', domain: 'example.com' },
      }),
    );
    expect(everyLogLine(logger)).toEqual([
      `SSO claim refused reason=reserved-issuer domain="example.com" issuer="https://auth.operator.example" org=${ORG_ID} user=u1 requestId=req-1`,
    ]);
  });
});

describe('upsertProvider create path', () => {
  it('requires clientSecret on first configuration', async () => {
    const { service, registerSSOProvider } = build();
    await expect(service.upsertProvider({}, upsertDto({ clientSecret: undefined }))).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(registerSSOProvider).not.toHaveBeenCalled();
  });

  it('rejects a non-HTTPS issuer when the body asks for the http issuer option', async () => {
    const { service, repo, discover } = build();
    await expect(
      service.upsertProvider({}, upsertDto({ issuer: 'http://127.0.0.1:5556/dex', allowHttpIssuer: true })),
    ).rejects.toThrow('OIDC issuer must use HTTPS');
    expect(discover).not.toHaveBeenCalled();
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('rejects a non-HTTPS issuer on first configuration before discovery or registration', async () => {
    const { service, repo, discover, registerSSOProvider } = build();
    const rejection = expect(
      service.upsertProvider({}, upsertDto({ issuer: 'http://127.0.0.1:5556/dex' })),
    ).rejects;
    await rejection.toBeInstanceOf(BadRequestException);
    await rejection.toThrow('OIDC issuer must use HTTPS');
    expect(discover).not.toHaveBeenCalled();
    expect(registerSSOProvider).not.toHaveBeenCalled();
    expect(repo.scopeRegistered).not.toHaveBeenCalled();
  });

  it('registers with skipDiscovery and locally discovered endpoints, then persists org scoping', async () => {
    const { service, repo, registerSSOProvider, discover } = build();
    await service.upsertProvider({ cookie: 'session' }, upsertDto());
    expect(discover).toHaveBeenCalledWith('https://idp.example.com');
    expect(registerSSOProvider).toHaveBeenCalledTimes(1);
    const call = registerSSOProvider.mock.calls[0][0];
    expect(call.headers).toEqual({ cookie: 'session' });
    expect(call.body).toMatchObject({
      providerId: PROVIDER_ID,
      issuer: 'https://idp.example.com',
      domain: 'example.com',
      oidcConfig: {
        clientId: 'client-1',
        skipDiscovery: true,
        discoveryEndpoint: 'https://idp.example.com/.well-known/openid-configuration',
        authorizationEndpoint: 'https://idp.example.com/authorize',
        tokenEndpoint: 'https://idp.example.com/token',
        jwksEndpoint: 'https://idp.example.com/jwks',
        userInfoEndpoint: 'https://idp.example.com/userinfo',
        tokenEndpointAuthentication: 'client_secret_basic',
      },
    });
    expect(isEncryptedSsoClientSecret(call.body.oidcConfig.clientSecret)).toBe(true);
    expect(decryptSsoClientSecret(TEST_PEPPER, call.body.oidcConfig.clientSecret)).toBe('secret-1');
    expect(repo.scopeRegistered).toHaveBeenCalledWith('row-1', {
      organizationId: ORG_ID,
      enabled: false,
      required: false,
      exactDomain: false,
      defaultRoleId: null,
      breakGlassUserId: null,
      demoteOnMissingClaim: false,
      rolesClaimName: null,
      domainVerificationToken: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
  });

  it('starts every new provider unverified with SSO disabled', async () => {
    const { service } = build();
    await expect(service.upsertProvider({}, upsertDto())).resolves.toMatchObject({
      enabled: false,
      required: false,
      domainVerification: { status: 'pending', verifiedAt: null },
    });
  });

  it('maps a unique-constraint race during registration to 409', async () => {
    const registerError = new Prisma.PrismaClientKnownRequestError(
      'Unique constraint failed on the fields: (`providerId`)',
      {
        code: 'P2002',
        clientVersion: 'test',
      },
    );
    const { service, repo } = build({ registerError });
    const rejection = expect(service.upsertProvider({}, upsertDto())).rejects;
    await rejection.toBeInstanceOf(ConflictException);
    await rejection.toThrow('already configured for this organization');
    expect(repo.scopeRegistered).not.toHaveBeenCalled();
  });

  it('rethrows unexpected register failures unchanged', async () => {
    const registerError = new Error('connect ECONNREFUSED db:5432');
    const { service, repo } = build({ registerError });
    await expect(service.upsertProvider({}, upsertDto())).rejects.toBe(registerError);
    expect(repo.scopeRegistered).not.toHaveBeenCalled();
  });

  it.each([
    ['a DNS failure', new Error('getaddrinfo ENOTFOUND idp')],
    ['a refused connection', new Error('connect ECONNREFUSED 10.51.10.4:443')],
    ['a timeout', new DiscoveryError('discovery_timeout', 'timed out')],
    ['an address that the guard refuses', new DiscoveryError('discovery_untrusted_origin', 'not trusted')],
    ['an issuer mismatch', new DiscoveryError('issuer_mismatch', 'raw internal detail')],
    ['an incomplete document', new DiscoveryError('discovery_incomplete', 'raw internal detail')],
    ['a private endpoint host', new DiscoveryError('discovery_private_host', 'resolves to 10.0.0.1')],
  ])('answers %s with the one generic 400 and registers nothing', async (_label, discoveryError) => {
    const { service, repo, registerSSOProvider } = build({ discoveryError });
    const error: unknown = await service.upsertProvider({}, upsertDto()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as BadRequestException).message).toBe('The issuer could not be verified.');
    expect(registerSSOProvider).not.toHaveBeenCalled();
    expect(repo.scopeRegistered).not.toHaveBeenCalled();
  });

  it('counts a failed discovery toward the lockout and records it with the issuer origin only', async () => {
    const { service, discoveryBudget, eventLog, logger } = build({
      discoveryError: new DiscoveryError('discovery_timeout', 'timed out'),
    });
    await expect(
      service.upsertProvider({}, upsertDto({ issuer: 'https://idp.example.com:443/realms/secret-path?token=abc' })),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(discoveryBudget.consume).toHaveBeenCalledWith(ORG_ID, 'u1', 'save');
    expect(discoveryBudget.recordFailure).toHaveBeenCalledWith(ORG_ID, 'u1');
    expect(eventLog.recordBestEffort).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: ORG_ID,
        actionKey: 'sso-provider.discovery-failed',
        outcome: 'FAILED',
        actorId: 'u1',
        targetLabel: 'https://idp.example.com',
        metadata: { issuer: 'https://idp.example.com' },
      }),
    );
    const lines = everyLogLine(logger);
    expect(lines).toEqual([
      `OIDC discovery failed issuer="https://idp.example.com" code=discovery_timeout org=${ORG_ID} user=u1 requestId=req-1`,
    ]);
  });

  it('runs no discovery and writes nothing when the discovery budget is spent', async () => {
    const { service, discoveryBudget, discover, registerSSOProvider } = build();
    discoveryBudget.consume.mockRejectedValue(new ThrottlerException());
    await expect(service.upsertProvider({}, upsertDto())).rejects.toBeInstanceOf(ThrottlerException);
    expect(discover).not.toHaveBeenCalled();
    expect(registerSSOProvider).not.toHaveBeenCalled();
  });

  it('records the create of a provider with the issuer origin', async () => {
    const { service, eventLog, discoveryBudget } = build();
    await service.upsertProvider({}, upsertDto());
    expect(discoveryBudget.recordFailure).not.toHaveBeenCalled();
    expect(eventLog.recordBestEffort).toHaveBeenCalledWith(
      expect.objectContaining({
        actionKey: 'sso-provider.created',
        outcome: 'SUCCEEDED',
        targetLabel: 'https://idp.example.com',
      }),
    );
  });

  it('requests only openid/email/profile scopes, dropping offline_access, for a generic OIDC provider', async () => {
    const { service, registerSSOProvider } = build();
    await service.upsertProvider({}, upsertDto());
    const { scopes } = registerSSOProvider.mock.calls[0][0].body.oidcConfig;
    expect(scopes).toEqual(['openid', 'email', 'profile']);
  });

  it('requests only openid/email/profile scopes for a Google-shaped issuer too, since no provider needs offline_access', async () => {
    const { service, registerSSOProvider } = build();
    await service.upsertProvider({}, upsertDto({ issuer: 'https://accounts.google.com' }));
    const { scopes } = registerSSOProvider.mock.calls[0][0].body.oidcConfig;
    expect(scopes).toEqual(['openid', 'email', 'profile']);
  });

  it('rolls back the registered row when org scoping fails', async () => {
    const { service, repo } = build();
    repo.scopeRegistered.mockRejectedValue(new Error('db down'));
    await expect(service.upsertProvider({}, upsertDto())).rejects.toThrow('db down');
    expect(repo.delete).toHaveBeenCalledWith(PROVIDER_ID);
  });

  it('rolls back the registered row when the registration answers with no row id', async () => {
    const { service, repo, registerSSOProvider } = build();
    registerSSOProvider.mockResolvedValue({});
    await expect(service.upsertProvider({}, upsertDto())).rejects.toThrow();
    expect(repo.scopeRegistered).not.toHaveBeenCalled();
    expect(repo.delete).toHaveBeenCalledWith(PROVIDER_ID);
  });

  it('answers 409 with no rollback when the registered row is gone before org scoping', async () => {
    const { service, repo } = build();
    repo.scopeRegistered.mockResolvedValue(null);
    const rejection = expect(service.upsertProvider({}, upsertDto())).rejects;
    await rejection.toBeInstanceOf(ConflictException);
    await rejection.toThrow('The SSO provider changed while this save was in progress; reload it and try again');
    expect(repo.delete).not.toHaveBeenCalled();
  });
});

describe('upsertProvider Entra multi-tenant issuer guardrail', () => {
  it.each(['common', 'organizations'])('rejects the unsubstituted %s discovery issuer with an actionable message', async (segment) => {
    const { service, discover, registerSSOProvider } = build();
    const rejection = expect(
      service.upsertProvider({}, upsertDto({ issuer: `https://login.microsoftonline.com/${segment}/v2.0` })),
    ).rejects;
    await rejection.toBeInstanceOf(BadRequestException);
    await rejection.toThrow(ENTRA_MULTI_TENANT_ISSUER_MESSAGE);
    expect(discover).not.toHaveBeenCalled();
    expect(registerSSOProvider).not.toHaveBeenCalled();
  });

  it('allows a tenant-specific Entra issuer through to discovery', async () => {
    const { service, discover } = build();
    await service.upsertProvider(
      {},
      upsertDto({ issuer: 'https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0' }),
    );
    expect(discover).toHaveBeenCalledWith('https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0');
  });

  it('rejects the placeholder issuer on an update path before touching the row', async () => {
    const { service, repo, discover } = build({ existing: rowFixture() });
    await expect(
      service.upsertProvider({}, upsertDto({ issuer: 'https://login.microsoftonline.com/common/v2.0' })),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(discover).not.toHaveBeenCalled();
    expect(repo.updateAndUnlinkAccountsIfUnchanged).not.toHaveBeenCalled();
  });
});

describe('upsertProvider required/enabled consistency', () => {
  it('rejects required=true with enabled=false with 400', async () => {
    const { service, repo, registerSSOProvider } = build({ existing: rowFixture() });
    const rejection = expect(service.upsertProvider({}, upsertDto({ enabled: false, required: true }))).rejects;
    await rejection.toBeInstanceOf(BadRequestException);
    await rejection.toThrow('must be enabled to require SSO');
    expect(registerSSOProvider).not.toHaveBeenCalled();
    expect(repo.updateIfUnchanged).not.toHaveBeenCalled();
  });

  it('rejects enabling SSO on first configuration because the domain cannot be verified yet', async () => {
    const { service, repo, registerSSOProvider } = build();
    const rejection = expect(service.upsertProvider({}, upsertDto({ enabled: true }))).rejects;
    await rejection.toBeInstanceOf(BadRequestException);
    await rejection.toThrow('Verify the domain before enabling or requiring SSO');
    expect(registerSSOProvider).not.toHaveBeenCalled();
    expect(repo.scopeRegistered).not.toHaveBeenCalled();
  });

  it('rejects enabling SSO while the domain is pending verification', async () => {
    const { service, repo } = build({ existing: rowFixture({ domainVerifiedAt: null, enabled: false }) });
    await expect(service.upsertProvider({}, upsertDto({ enabled: true }))).rejects.toBeInstanceOf(BadRequestException);
    expect(repo.updateIfUnchanged).not.toHaveBeenCalled();
  });

  it('rejects requiring SSO while the domain is pending verification', async () => {
    const { service, repo } = build({ existing: rowFixture({ domainVerifiedAt: null, enabled: false }) });
    await expect(service.upsertProvider({}, upsertDto({ required: true }))).rejects.toBeInstanceOf(BadRequestException);
    expect(repo.updateIfUnchanged).not.toHaveBeenCalled();
  });

  it('rejects enabling SSO while the domain was displaced by another organization', async () => {
    const existing = rowFixture({ domainVerifiedAt: null, domainSupersededAt: new Date('2026-02-01'), enabled: false });
    const { service } = build({ existing });
    await expect(service.upsertProvider({}, upsertDto({ enabled: true }))).rejects.toBeInstanceOf(BadRequestException);
  });

  it('keeps an unverified provider disabled and not required when the flags are omitted', async () => {
    const { service, repo } = build({ existing: rowFixture({ domainVerifiedAt: null, enabled: false }) });
    await service.upsertProvider({}, upsertDto({ clientId: 'client-2' }));
    expect(repo.updateIfUnchanged.mock.calls[0][1]).toMatchObject({ enabled: false, required: false });
  });

  it('rejects disabling the provider while required is preserved from the existing row', async () => {
    const { service, repo } = build({ existing: rowFixture({ required: true }) });
    await expect(service.upsertProvider({}, upsertDto({ enabled: false }))).rejects.toBeInstanceOf(BadRequestException);
    expect(repo.updateIfUnchanged).not.toHaveBeenCalled();
  });

  it('rejects requiring sso while the existing row is disabled', async () => {
    const { service, repo } = build({ existing: rowFixture({ enabled: false }) });
    await expect(service.upsertProvider({}, upsertDto({ required: true }))).rejects.toBeInstanceOf(BadRequestException);
    expect(repo.updateIfUnchanged).not.toHaveBeenCalled();
  });

  it('allows requiring sso when enabling in the same request', async () => {
    const { service, repo } = build({ existing: rowFixture({ enabled: false }) });
    await service.upsertProvider({}, upsertDto({ enabled: true, required: true }));
    expect(repo.updateIfUnchanged.mock.calls[0][1]).toMatchObject({ enabled: true, required: true });
  });
});

describe('upsertProvider under api-key auth', () => {
  it('creates the provider directly, owned by the key user, without a Better Auth session', async () => {
    const { service, repo, registerSSOProvider } = build({ apiKeyAuth: true });
    await service.upsertProvider({}, upsertDto());
    expect(registerSSOProvider).not.toHaveBeenCalled();
    expect(repo.create).toHaveBeenCalledTimes(1);
    const data = repo.create.mock.calls[0][0];
    expect(data).toMatchObject({
      providerId: PROVIDER_ID,
      userId: 'api-key-user',
      organizationId: ORG_ID,
      enabled: false,
      required: false,
    });
    expect(data.domainVerificationToken).toMatch(/^[0-9a-f]{64}$/);
  });

  it('stores the same oidcConfig shape Better Auth writes, with the secret encrypted', async () => {
    const { service, repo } = build({ apiKeyAuth: true });
    await service.upsertProvider({}, upsertDto({ clientSecret: 'plain-secret' }));
    const stored = JSON.parse(repo.create.mock.calls[0][0].oidcConfig);
    expect(Object.keys(stored).sort()).toEqual(
      [
        'authorizationEndpoint',
        'clientId',
        'clientSecret',
        'discoveryEndpoint',
        'issuer',
        'jwksEndpoint',
        'overrideUserInfo',
        'scopes',
        'tokenEndpoint',
        'tokenEndpointAuthentication',
        'userInfoEndpoint',
      ].sort(),
    );
    expect(stored.clientSecret).not.toBe('plain-secret');
    expect(isEncryptedSsoClientSecret(stored.clientSecret)).toBe(true);
  });

  it('still requires the configure-sso permission', async () => {
    const { service, repo } = build({ apiKeyAuth: true, permitted: false });
    await expect(service.upsertProvider({}, upsertDto())).rejects.toBeInstanceOf(ForbiddenException);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('maps a duplicate provider to 409', async () => {
    const { service, repo } = build({ apiKeyAuth: true });
    repo.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'test' }),
    );
    await expect(service.upsertProvider({}, upsertDto())).rejects.toBeInstanceOf(ConflictException);
  });

  it('updates an existing provider and deletes it', async () => {
    const { service, repo } = build({ apiKeyAuth: true, existing: rowFixture() });
    await service.upsertProvider({}, upsertDto({ enabled: false }));
    expect(repo.updateIfUnchanged).toHaveBeenCalled();
    await service.deleteProvider();
    expect(repo.deleteWithLinkedAccountsIfUnchanged).toHaveBeenCalled();
  });
});

describe('upsertProvider update path', () => {
  const updatedOidcConfig = (repo: ReturnType<typeof build>['repo']) => {
    const { oidcConfig } = repo.updateIfUnchanged.mock.calls[0][1];
    return JSON.parse(oidcConfig ?? '');
  };
  const unlinkedOidcConfig = (repo: ReturnType<typeof build>['repo']) => {
    const { oidcConfig } = repo.updateAndUnlinkAccountsIfUnchanged.mock.calls[0][1];
    return JSON.parse(oidcConfig ?? '');
  };

  it('updates in place with the stored secret when clientSecret is omitted on a config change', async () => {
    const { service, repo, registerSSOProvider } = build({ existing: rowFixture() });
    await service.upsertProvider({}, upsertDto({ clientSecret: undefined, clientId: 'client-2' }));
    expect(repo.delete).not.toHaveBeenCalled();
    expect(registerSSOProvider).not.toHaveBeenCalled();
    const oidcConfig = updatedOidcConfig(repo);
    expect(isEncryptedSsoClientSecret(oidcConfig.clientSecret)).toBe(true);
    expect(decryptSsoClientSecret(TEST_PEPPER, oidcConfig.clientSecret)).toBe('secret-1');
    expect(oidcConfig.clientId).toBe('client-2');
  });

  it('updates in place with the new secret when clientSecret is provided', async () => {
    const { service, repo } = build({ existing: rowFixture() });
    await service.upsertProvider({}, upsertDto({ clientSecret: 'secret-2' }));
    expect(decryptSsoClientSecret(TEST_PEPPER, updatedOidcConfig(repo).clientSecret)).toBe('secret-2');
  });

  it('preserves enabled when omitted', async () => {
    const { service, repo } = build({ existing: rowFixture({ enabled: false }) });
    await service.upsertProvider({}, upsertDto());
    expect(repo.updateIfUnchanged.mock.calls[0][1]).toMatchObject({ enabled: false, required: false });
  });

  it('preserves required when omitted', async () => {
    const { service, repo } = build({ existing: rowFixture({ required: true }) });
    await service.upsertProvider({}, upsertDto());
    expect(repo.updateIfUnchanged.mock.calls[0][1]).toMatchObject({ enabled: true, required: true });
  });

  it('replaces the idp through the account-unlinking write when the issuer changes', async () => {
    const { service, repo, registerSSOProvider } = build({ existing: rowFixture() });
    await service.upsertProvider(
      { cookie: 'session' },
      upsertDto({ issuer: 'https://new-idp.example.com', clientSecret: undefined }),
    );
    expect(repo.delete).not.toHaveBeenCalled();
    expect(registerSSOProvider).not.toHaveBeenCalled();
    expect(repo.updateIfUnchanged).not.toHaveBeenCalled();
    expect(repo.updateAndUnlinkAccountsIfUnchanged).toHaveBeenCalledTimes(1);
    const [read, data] = repo.updateAndUnlinkAccountsIfUnchanged.mock.calls[0];
    expect(read).toEqual(rowFixture());
    expect(data).toMatchObject({
      organizationId: ORG_ID,
      issuer: 'https://new-idp.example.com',
      domain: 'example.com',
    });
    const written = JSON.parse(data.oidcConfig);
    expect(isEncryptedSsoClientSecret(written.clientSecret)).toBe(true);
    expect(decryptSsoClientSecret(TEST_PEPPER, written.clientSecret)).toBe('secret-1');
    const { clientSecret: _clientSecret, ...rest } = written;
    expect(rest).toEqual({
      issuer: 'https://new-idp.example.com',
      clientId: 'client-1',
      skipDiscovery: true,
      scopes: ['openid', 'email', 'profile'],
      discoveryEndpoint: 'https://new-idp.example.com/.well-known/openid-configuration',
      authorizationEndpoint: 'https://new-idp.example.com/authorize',
      tokenEndpoint: 'https://new-idp.example.com/token',
      jwksEndpoint: 'https://new-idp.example.com/jwks',
      userInfoEndpoint: 'https://new-idp.example.com/userinfo',
      tokenEndpointAuthentication: 'client_secret_basic',
    });
  });

  it('preserves unrecognized stored oidc fields on a config change', async () => {
    const existing = rowFixture({
      oidcConfig: JSON.stringify({ clientId: 'client-1', clientSecret: 'secret-1', pkce: true }),
    });
    const { service, repo } = build({ existing });
    await service.upsertProvider({}, upsertDto({ issuer: 'https://new-idp.example.com' }));
    expect(unlinkedOidcConfig(repo).pkce).toBe(true);
  });

  it('preserves enabled and required on an issuer change', async () => {
    const { service, repo } = build({ existing: rowFixture({ required: true }) });
    await service.upsertProvider({}, upsertDto({ issuer: 'https://new-idp.example.com' }));
    const data = repo.updateAndUnlinkAccountsIfUnchanged.mock.calls[0][1];
    expect(data.enabled).toBe(true);
    expect(data.required).toBe(true);
  });

  it('rejects an issuer change without any client secret before touching the row', async () => {
    const { service, repo, registerSSOProvider } = build({ existing: rowFixture({ oidcConfig: null }) });
    await expect(
      service.upsertProvider({}, upsertDto({ issuer: 'https://new-idp.example.com', clientSecret: undefined })),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(repo.updateIfUnchanged).not.toHaveBeenCalled();
    expect(repo.updateAndUnlinkAccountsIfUnchanged).not.toHaveBeenCalled();
    expect(registerSSOProvider).not.toHaveBeenCalled();
  });

  it('resets verification, rotates the token, disables SSO and unlinks accounts when the domain changes', async () => {
    const { service, repo, registerSSOProvider } = build({ existing: rowFixture({ enabled: true, required: true }) });
    await service.upsertProvider({}, upsertDto({ domain: 'new.example.com' }));
    expect(registerSSOProvider).not.toHaveBeenCalled();
    expect(repo.updateIfUnchanged).not.toHaveBeenCalled();
    const data = repo.updateAndUnlinkAccountsIfUnchanged.mock.calls[0][1];
    expect(data).toMatchObject({
      domain: 'new.example.com',
      enabled: false,
      required: false,
      domainVerifiedAt: null,
      domainSupersededAt: null,
    });
    expect(data.domainVerificationToken).toMatch(/^[0-9a-f]{64}$/);
    expect(data.domainVerificationToken).not.toBe('tok-1');
  });

  it('rejects enabling SSO in the same request that changes the domain', async () => {
    const { service, repo } = build({ existing: rowFixture() });
    await expect(
      service.upsertProvider({}, upsertDto({ domain: 'new.example.com', enabled: true })),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(repo.updateAndUnlinkAccountsIfUnchanged).not.toHaveBeenCalled();
  });

  it('does not call better-auth when the config is unchanged', async () => {
    const { service, registerSSOProvider } = build({ existing: rowFixture() });
    await service.upsertProvider({}, upsertDto());
    expect(registerSSOProvider).not.toHaveBeenCalled();
  });

  it('rethrows unexpected update failures unchanged', async () => {
    const updateError = new Error('db down');
    const { service, repo } = build({ existing: rowFixture() });
    repo.updateAndUnlinkAccountsIfUnchanged.mockRejectedValue(updateError);
    await expect(service.upsertProvider({}, upsertDto({ issuer: 'https://new-idp.example.com' }))).rejects.toBe(
      updateError,
    );
  });

  it.each([
    ['a save in place', { enabled: false }, 'updateIfUnchanged'],
    ['an issuer change', { issuer: 'https://new-idp.example.com' }, 'updateAndUnlinkAccountsIfUnchanged'],
  ] as const)('answers 409 when the row changed under %s', async (_label, change, write) => {
    const { service, repo } = build({ existing: rowFixture() });
    repo[write].mockResolvedValue(null);
    const rejection = expect(service.upsertProvider({}, upsertDto(change))).rejects;
    await rejection.toBeInstanceOf(ConflictException);
    await rejection.toThrow('The SSO provider changed while this save was in progress; reload it and try again');
  });

  it('writes in place against the row that the request read', async () => {
    const existing = rowFixture({ defaultRoleId: 'role-1' });
    const { service, repo } = build({ existing });
    await service.upsertProvider({}, upsertDto({ enabled: false }));
    expect(repo.updateIfUnchanged.mock.calls[0][0]).toBe(existing);
  });

  it('keeps the existing row untouched when discovery fails on a config change', async () => {
    const { service, repo, registerSSOProvider } = build({
      existing: rowFixture(),
      discoveryError: new Error('discovery failed'),
    });
    await expect(
      service.upsertProvider({}, upsertDto({ issuer: 'https://new-idp.example.com' })),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(registerSSOProvider).not.toHaveBeenCalled();
    expect(repo.updateIfUnchanged).not.toHaveBeenCalled();
    expect(repo.updateAndUnlinkAccountsIfUnchanged).not.toHaveBeenCalled();
  });

  it('discovers the new issuer once, before updating the row', async () => {
    const { service, repo, discover } = build({ existing: rowFixture() });
    await service.upsertProvider({}, upsertDto({ issuer: 'https://new-idp.example.com' }));
    expect(discover).toHaveBeenCalledTimes(1);
    expect(discover).toHaveBeenCalledWith('https://new-idp.example.com');
    expect(discover.mock.invocationCallOrder[0]).toBeLessThan(repo.updateAndUnlinkAccountsIfUnchanged.mock.invocationCallOrder[0]);
  });

  it('re-links an orphaned row missing organizationId', async () => {
    const { service, repo } = build({ existing: rowFixture({ organizationId: null }) });
    await service.upsertProvider({}, upsertDto());
    expect(repo.updateIfUnchanged.mock.calls[0][1].organizationId).toBe(ORG_ID);
  });

  it('allows a rolesClaimName-only update to a provider whose stored issuer is non-HTTPS (e.g. a local-dev fixture)', async () => {
    const existing = rowFixture({
      issuer: 'http://127.0.0.1:5556/dex',
      oidcConfig: JSON.stringify({
        issuer: 'http://127.0.0.1:5556/dex',
        clientId: 'client-1',
        clientSecret: 'secret-1',
        discoveryEndpoint: 'http://127.0.0.1:5556/dex/.well-known/openid-configuration',
      }),
    });
    const { service, repo, discover } = build({ existing });
    await expect(
      service.upsertProvider({}, upsertDto({ issuer: 'http://127.0.0.1:5556/dex', rolesClaimName: 'app_roles' })),
    ).resolves.toMatchObject({ issuer: 'http://127.0.0.1:5556/dex' });
    // The HTTPS guard never fires for this unchanged issuer; discovery still runs (rolesClaimName changed the
    // config), proving the fix is specifically about not rejecting the stored value, not skipping discovery.
    expect(discover).toHaveBeenCalledWith('http://127.0.0.1:5556/dex');
    expect(repo.updateAndUnlinkAccountsIfUnchanged).not.toHaveBeenCalled();
    const written = JSON.parse(repo.updateIfUnchanged.mock.calls[0][1].oidcConfig);
    expect(written.mapping).toEqual({ email: 'email', name: 'name', extraFields: { app_roles: 'app_roles' } });
    expect(storedConfigForwardsClaim(repo.updateIfUnchanged.mock.calls[0][1].oidcConfig, 'app_roles')).toBe(true);
  });

  it('still rejects changing a stored non-HTTPS issuer to a new non-HTTPS value', async () => {
    const existing = rowFixture({ issuer: 'http://127.0.0.1:5556/dex' });
    const { service, repo, discover, registerSSOProvider } = build({ existing });
    const rejection = expect(
      service.upsertProvider({}, upsertDto({ issuer: 'http://other-dex.internal:5556/dex' })),
    ).rejects;
    await rejection.toBeInstanceOf(BadRequestException);
    await rejection.toThrow('OIDC issuer must use HTTPS');
    expect(discover).not.toHaveBeenCalled();
    expect(registerSSOProvider).not.toHaveBeenCalled();
    expect(repo.updateIfUnchanged).not.toHaveBeenCalled();
    expect(repo.updateAndUnlinkAccountsIfUnchanged).not.toHaveBeenCalled();
  });
});

describe('response redaction', () => {
  it('never returns a clientSecret key from getProvider', async () => {
    const { service } = build({ existing: rowFixture() });
    const result = await service.getProvider();
    expect(Object.keys(result)).not.toContain('clientSecret');
    expect(result.clientId).toBe('client-1');
  });

  it('returns the verification block with the record to publish', async () => {
    const { service } = build({ existing: rowFixture() });
    await expect(service.getProvider()).resolves.toMatchObject({
      domainVerification: {
        status: 'verified',
        recordName: '_hydraos-sso.example.com',
        recordValue: 'hydraos-sso-verification=tok-1',
        verifiedAt: new Date('2026-01-01'),
      },
    });
  });

  it('reports pending and superseded states', async () => {
    const pending = build({ existing: rowFixture({ domainVerifiedAt: null }) });
    await expect(pending.service.getProvider()).resolves.toMatchObject({ domainVerification: { status: 'pending' } });
    const superseded = build({
      existing: rowFixture({ domainVerifiedAt: null, domainSupersededAt: new Date('2026-02-01') }),
    });
    await expect(superseded.service.getProvider()).resolves.toMatchObject({
      domainVerification: { status: 'superseded', verifiedAt: null },
    });
  });

  it('generates and persists a token for a row that has none', async () => {
    const { service, repo } = build({ existing: rowFixture({ domainVerificationToken: null }) });
    repo.update.mockImplementation((_id: string, data: SsoProviderWrite) =>
      Promise.resolve({ ...rowFixture({ domainVerificationToken: null }), ...data }),
    );
    const result = await service.getProvider();
    expect(repo.update).toHaveBeenCalledWith(PROVIDER_ID, { domainVerificationToken: expect.any(String) });
    expect(result.domainVerification.recordValue).toMatch(/^hydraos-sso-verification=[0-9a-f]{64}$/);
  });

  it('never returns a clientSecret key from upsertProvider', async () => {
    const { service } = build({ existing: rowFixture() });
    const result = await service.upsertProvider({}, upsertDto());
    expect(Object.keys(result)).not.toContain('clientSecret');
    expect(JSON.stringify(result)).not.toContain('secret-1');
  });

  it('answers 404 rather than an empty 200 when no provider is configured', async () => {
    const { service } = build();
    await expect(service.getProvider()).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('rolesClaimName', () => {
  it('sets rolesClaimName on first configuration', async () => {
    const { service, repo } = build();
    await service.upsertProvider({}, upsertDto({ rolesClaimName: 'roles' }));
    expect(repo.scopeRegistered.mock.calls[0][1]).toMatchObject({ rolesClaimName: 'roles' });
  });

  it('keeps the stored rolesClaimName when omitted on update', async () => {
    const { service, repo } = build({ existing: rowFixture({ rolesClaimName: 'roles' }) });
    await service.upsertProvider({}, upsertDto());
    expect(repo.updateIfUnchanged.mock.calls[0][1]).toMatchObject({ rolesClaimName: 'roles' });
  });

  it('clears rolesClaimName when explicitly set to null', async () => {
    const { service, repo } = build({ existing: rowFixture({ rolesClaimName: 'roles' }) });
    await service.upsertProvider({}, upsertDto({ rolesClaimName: null }));
    expect(repo.updateIfUnchanged.mock.calls[0][1]).toMatchObject({ rolesClaimName: null });
  });

  it('carries rolesClaimName through a config-changing update', async () => {
    const { service, repo } = build({ existing: rowFixture({ rolesClaimName: 'roles' }) });
    await service.upsertProvider({}, upsertDto({ issuer: 'https://new-idp.example.com', rolesClaimName: 'app_roles' }));
    expect(repo.updateAndUnlinkAccountsIfUnchanged.mock.calls[0][1]).toMatchObject({ rolesClaimName: 'app_roles' });
  });

  it('returns rolesClaimName from getProvider', async () => {
    const { service } = build({ existing: rowFixture({ rolesClaimName: 'roles' }) });
    await expect(service.getProvider()).resolves.toMatchObject({ rolesClaimName: 'roles' });
  });

  it('writes oidcConfig.mapping.extraFields for the claim name on first registration, so better-auth forwards it to provisionUser', async () => {
    const { service, registerSSOProvider } = build();
    await service.upsertProvider({}, upsertDto({ rolesClaimName: 'roles' }));
    const { mapping } = registerSSOProvider.mock.calls[0][0].body.oidcConfig;
    expect(mapping).toEqual({ email: 'email', name: 'name', extraFields: { roles: 'roles' } });
  });

  it('omits oidcConfig.mapping when no claim name is configured', async () => {
    const { service, registerSSOProvider } = build();
    await service.upsertProvider({}, upsertDto());
    expect(registerSSOProvider.mock.calls[0][0].body.oidcConfig.mapping).toBeUndefined();
  });

  it('omits oidcConfig.userInfoEndpoint when a claim name is configured, so @better-auth/sso reads ' +
    'extraFields from the verified ID token (Cognito never exposes cognito:groups via userinfo)', async () => {
    const { service, registerSSOProvider } = build();
    await service.upsertProvider({}, upsertDto({ rolesClaimName: 'roles' }));
    expect(registerSSOProvider.mock.calls[0][0].body.oidcConfig.userInfoEndpoint).toBeUndefined();
  });

  it('maps emailVerified to the xms_edov claim for an Entra issuer and reads it from the ID token', async () => {
    const { service, registerSSOProvider } = build();
    await service.upsertProvider({}, upsertDto({ issuer: 'https://login.microsoftonline.com/tenant-1/v2.0' }));
    const oidcConfig = registerSSOProvider.mock.calls[0][0].body.oidcConfig;
    expect(oidcConfig.mapping).toEqual({ email: 'email', name: 'name', emailVerified: 'xms_edov' });
    expect(oidcConfig.userInfoEndpoint).toBeUndefined();
  });

  it('keeps the roles claim extraFields next to the xms_edov mapping for an Entra issuer', async () => {
    const { service, registerSSOProvider } = build();
    await service.upsertProvider(
      {},
      upsertDto({ issuer: 'https://login.microsoftonline.com/tenant-1/v2.0', rolesClaimName: 'roles' }),
    );
    expect(registerSSOProvider.mock.calls[0][0].body.oidcConfig.mapping).toEqual({
      email: 'email',
      name: 'name',
      emailVerified: 'xms_edov',
      extraFields: { roles: 'roles' },
    });
  });

  it('does not map emailVerified for a non-Entra issuer', async () => {
    const { service, registerSSOProvider } = build();
    await service.upsertProvider({}, upsertDto({ rolesClaimName: 'roles' }));
    expect(registerSSOProvider.mock.calls[0][0].body.oidcConfig.mapping).not.toHaveProperty('emailVerified');
  });

  it('keeps oidcConfig.userInfoEndpoint when no claim name is configured', async () => {
    const { service, registerSSOProvider } = build();
    await service.upsertProvider({}, upsertDto());
    expect(registerSSOProvider.mock.calls[0][0].body.oidcConfig.userInfoEndpoint).toBe('https://idp.example.com/userinfo');
  });

  it('a rolesClaimName-only change still rewrites oidcConfig.mapping, even though no other config field changed', async () => {
    const { service, repo } = build({ existing: rowFixture({ rolesClaimName: null }) });
    await service.upsertProvider({}, upsertDto({ rolesClaimName: 'app_roles' }));
    expect(repo.updateAndUnlinkAccountsIfUnchanged).not.toHaveBeenCalled();
    const written = JSON.parse(repo.updateIfUnchanged.mock.calls[0][1].oidcConfig);
    expect(written.mapping).toEqual({ email: 'email', name: 'name', extraFields: { app_roles: 'app_roles' } });
  });
});

describe('role mapping CRUD', () => {
  it('rejects listing without configure-sso', async () => {
    const { service, roleMappings } = build({ permitted: false });
    await expect(service.listRoleMappings()).rejects.toBeInstanceOf(ForbiddenException);
    expect(roleMappings.findAllForProvider).not.toHaveBeenCalled();
  });

  it('records the refusal of listing through requirePermission', async () => {
    const { service, ctx } = build({ permitted: false });
    await expect(service.listRoleMappings()).rejects.toBeInstanceOf(ForbiddenException);
    expect(ctx.requirePermission).toHaveBeenCalledTimes(1);
    expect(ctx.requirePermission).toHaveBeenCalledWith('organization', 'configure-sso');
  });

  it('404s listing when no provider is configured and records no intent', async () => {
    const { service, ctx } = build();
    await expect(service.listRoleMappings()).rejects.toBeInstanceOf(NotFoundException);
    expect(ctx.requirePermission).not.toHaveBeenCalled();
  });

  it('records no intent for an allowed listing', async () => {
    const { service, ctx } = build({ existing: rowFixture() });
    await service.listRoleMappings();
    expect(ctx.hasPermission).toHaveBeenCalledWith('organization', 'configure-sso');
    expect(ctx.requirePermission).not.toHaveBeenCalled();
  });

  it('lists mappings for the configured provider', async () => {
    const { service, roleMappings } = build({
      existing: rowFixture(),
      mappings: [
        {
          id: 'mapping-1',
          externalValue: 'Admin',
          internalRoleId: 'role-admin',
          internalRole: { name: 'Admin' },
          createdAt: new Date('2026-01-01'),
          updatedAt: new Date('2026-01-02'),
        },
      ],
    });
    await expect(service.listRoleMappings()).resolves.toEqual([
      {
        id: 'mapping-1',
        externalValue: 'Admin',
        internalRoleId: 'role-admin',
        internalRoleName: 'Admin',
        createdAt: new Date('2026-01-01'),
        updatedAt: new Date('2026-01-02'),
      },
    ]);
    expect(roleMappings.findAllForProvider).toHaveBeenCalledWith(PROVIDER_ID);
  });

  it('404s upsert when no provider is configured', async () => {
    const { service } = build();
    await expect(
      service.upsertRoleMapping({ externalValue: 'Admin', internalRoleId: 'role-admin' }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('404s delete when the mapping does not exist for this provider', async () => {
    const { service, roleMappings } = build({ existing: rowFixture() });
    await expect(service.deleteRoleMapping('missing')).rejects.toBeInstanceOf(NotFoundException);
    expect(roleMappings.delete).not.toHaveBeenCalled();
  });

  it('refuses an api key on delete and deletes nothing', async () => {
    const { service, roleMappings, ctx } = build({
      apiKeyAuth: true,
      existing: rowFixture(),
      mappingRow: { id: 'mapping-1', externalValue: 'Admin' },
    });
    await expect(service.deleteRoleMapping('mapping-1')).rejects.toThrow(
      'Role mappings can be changed only from a signed-in session',
    );
    expect(ctx.finalizeIntents).toHaveBeenCalledWith(['allowed-intent']);
    expect(ctx.pushIntent).toHaveBeenCalledTimes(1);
    expect(ctx.pushIntent).toHaveBeenCalledWith('organization', 'configure-sso', true);
    expect(roleMappings.findByIdForProvider).not.toHaveBeenCalled();
    expect(roleMappings.delete).not.toHaveBeenCalled();
  });

  it('deletes an existing mapping and writes an audit line', async () => {
    const { service, roleMappings, ctx, logger } = build({
      existing: rowFixture(),
      mappingRow: { id: 'mapping-1', externalValue: 'Admin' },
    });
    await expect(service.deleteRoleMapping('mapping-1')).resolves.toEqual({ success: true });
    expect(roleMappings.delete).toHaveBeenCalledWith('mapping-1', LOCK_TX);
    expect(ctx.buildAuditPayload).toHaveBeenCalled();
    expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('actor=a@example.com'));
  });
});

const ROLE_CATALOG: RbacConfig = {
  permissions: [
    { resource: 'organization', action: 'manage-owners', description: '', audit: 'mutating' },
    { resource: 'organization', action: 'configure-sso', description: '', audit: 'mutating' },
    { resource: 'member', action: 'read', description: '', audit: 'read-only' },
    { resource: 'billing', action: 'manage', description: '', audit: 'mutating' },
    { resource: 'fleet', action: 'operate', description: '', audit: 'mutating', scope: 'operator' },
  ],
  systemRoles: [],
};
const OWNER_KEYS = ['organization:manage-owners', 'organization:configure-sso', 'member:read', 'billing:manage'];
const ADMIN_KEYS = ['organization:configure-sso', 'member:read'];

const roleRow = (id: string, keys: string[], organizationId: string | null = ORG_ID) => ({
  id,
  name: id,
  archivedAt: null,
  organizationId,
  rolePermissions: keys.map((key) => {
    const [resource, action] = key.split(':');
    return { permission: { resource, action } };
  }),
});

const ROLES = [
  roleRow('role-reader', ['member:read']),
  roleRow('role-admin', ADMIN_KEYS),
  roleRow('role-billing', ['member:read', 'billing:manage']),
  roleRow('role-fleet', ['member:read', 'fleet:operate']),
  roleRow('role-owner', OWNER_KEYS),
  roleRow('role-foreign', ['member:read'], 'org-2'),
];

function buildWithRbac(opts: {
  actorPermissions: readonly string[];
  apiKeyAuth?: boolean;
  stored?: { externalValue: string; internalRoleId: string }[];
}) {
  const rolesById = new Map(ROLES.map((role) => [role.id, role]));
  const roleReads: boolean[] = [];
  const writes: boolean[] = [];
  const rbacLock = { open: false, roleReads, writes };
  const findRole = vi.fn(({ where }: { where: { id: string } }) => {
    rbacLock.roleReads.push(rbacLock.open);
    return Promise.resolve(rolesById.get(where.id) ?? null);
  });
  const lockTx = { $executeRaw: vi.fn().mockResolvedValue(1), organizationMemberRole: { findUnique: findRole } };
  const transaction = vi.fn(async (action: (tx: typeof lockTx) => Promise<unknown>) => {
    rbacLock.open = true;
    try {
      return await action(lockTx);
    } finally {
      rbacLock.open = false;
    }
  });
  const rbacPrisma = { $transaction: transaction, organizationMemberRole: { findUnique: findRole } };
  const built = build({
    existing: rowFixture(),
    apiKeyAuth: opts.apiKeyAuth,
    actorPermissions: opts.actorPermissions,
    rbacService: new RbacService(rbacPrisma as never, ROLE_CATALOG),
  });
  const mappingRow = (externalValue: string, internalRoleId: string) => ({
    id: `mapping-${externalValue}`,
    externalValue,
    internalRoleId,
    internalRole: { name: internalRoleId },
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-02'),
  });
  const stored = new Map(
    (opts.stored ?? []).map((mapping) => [
      mapping.externalValue,
      mappingRow(mapping.externalValue, mapping.internalRoleId),
    ]),
  );
  built.roleMappings.findAllForProvider.mockImplementation(() => Promise.resolve([...stored.values()]));
  built.roleMappings.findByIdForProvider.mockImplementation((id: string) =>
    Promise.resolve([...stored.values()].find((row) => row.id === id) ?? null),
  );
  built.roleMappings.delete.mockImplementation((id: string) => {
    rbacLock.writes.push(rbacLock.open);
    for (const [key, row] of stored) if (row.id === id) stored.delete(key);
    return Promise.resolve(undefined);
  });
  built.roleMappings.findByExternalValue.mockImplementation((_providerId: string, externalValue: string) =>
    Promise.resolve(stored.get(externalValue) ?? null),
  );
  built.roleMappings.upsert.mockImplementation((_providerId: string, externalValue: string, internalRoleId: string) => {
    rbacLock.writes.push(rbacLock.open);
    const row = mappingRow(externalValue, internalRoleId);
    stored.set(externalValue, row);
    return Promise.resolve(row);
  });
  return { ...built, findRole, rbacLock, lockTx, transaction };
}

describe('upsertRoleMapping role assignability', () => {
  it('refuses a role holding a permission the actor lacks, with the shared grant message', async () => {
    const { service, roleMappings } = buildWithRbac({ actorPermissions: ADMIN_KEYS });
    const rejection = expect(
      service.upsertRoleMapping({ externalValue: 'Finance', internalRoleId: 'role-billing' }),
    ).rejects;
    await rejection.toBeInstanceOf(ForbiddenException);
    await rejection.toThrow('Cannot grant permissions you do not hold: billing:manage');
    expect(roleMappings.upsert).not.toHaveBeenCalled();
  });

  it('refuses an owner-capable actor that lacks one permission of the role', async () => {
    const { service, roleMappings } = buildWithRbac({ actorPermissions: OWNER_KEYS });
    await expect(
      service.upsertRoleMapping({ externalValue: 'Operators', internalRoleId: 'role-fleet' }),
    ).rejects.toThrow('Cannot grant permissions you do not hold: fleet:operate');
    expect(roleMappings.upsert).not.toHaveBeenCalled();
  });

  it('maps a claim value to a role the actor covers and writes an audit line', async () => {
    const { service, roleMappings, ctx, logger } = buildWithRbac({ actorPermissions: ADMIN_KEYS });
    const result = await service.upsertRoleMapping({ externalValue: '  Readers  ', internalRoleId: 'role-reader' });
    expect(roleMappings.upsert).toHaveBeenCalledWith(PROVIDER_ID, 'Readers', 'role-reader', expect.anything());
    expect(result).toMatchObject({
      externalValue: 'Readers',
      internalRoleId: 'role-reader',
      internalRoleName: 'role-reader',
    });
    expect(ctx.buildAuditPayload).toHaveBeenCalledTimes(1);
    expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('actor=a@example.com'));
  });

  it('writes no audit line for a refused mapping', async () => {
    const { service, ctx, logger } = buildWithRbac({ actorPermissions: ADMIN_KEYS });
    await expect(
      service.upsertRoleMapping({ externalValue: 'Finance', internalRoleId: 'role-billing' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(ctx.buildAuditPayload).not.toHaveBeenCalled();
    expect(logger.log).not.toHaveBeenCalled();
  });

  it('refuses every api key on upsert, whatever the key scope covers', async () => {
    const scope = { organization: ['configure-sso'] };
    const { permissions } = resolveEffectiveApiKeyPermissions(scope, new Set(ADMIN_KEYS));
    for (const actorPermissions of [ADMIN_KEYS, OWNER_KEYS, [...permissions]]) {
      const { service, roleMappings, findRole, transaction, ctx } = buildWithRbac({ actorPermissions, apiKeyAuth: true });
      await expect(
        service.upsertRoleMapping({ externalValue: 'Readers', internalRoleId: 'role-reader' }),
      ).rejects.toThrow('Role mappings can be changed only from a signed-in session');
      expect(ctx.finalizeIntents).toHaveBeenCalledWith(['allowed-intent']);
      expect(ctx.pushIntent).toHaveBeenCalledTimes(1);
      expect(ctx.pushIntent).toHaveBeenCalledWith('organization', 'configure-sso', true);
      expect(findRole).not.toHaveBeenCalled();
      expect(transaction).not.toHaveBeenCalled();
      expect(roleMappings.upsert).not.toHaveBeenCalled();
    }
  });

  it('refuses a key without configure-sso before any read', async () => {
    const { service, repo, roleMappings, findRole } = buildWithRbac({
      actorPermissions: ['member:read'],
      apiKeyAuth: true,
    });
    await expect(
      service.upsertRoleMapping({ externalValue: 'Readers', internalRoleId: 'role-reader' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(repo.findByProviderId).not.toHaveBeenCalled();
    expect(findRole).not.toHaveBeenCalled();
    expect(roleMappings.upsert).not.toHaveBeenCalled();
  });

  it('refuses an owner-capable role for an actor that is not owner-capable', async () => {
    const { service, roleMappings } = buildWithRbac({ actorPermissions: ADMIN_KEYS });
    const rejection = expect(
      service.upsertRoleMapping({ externalValue: 'Owners', internalRoleId: 'role-owner' }),
    ).rejects;
    await rejection.toBeInstanceOf(ForbiddenException);
    await rejection.toThrow('Only an owner-capable identity can grant owner access');
    expect(roleMappings.upsert).not.toHaveBeenCalled();
  });

  it('lets an owner-capable actor map a claim value to an owner-capable role', async () => {
    const { service, roleMappings } = buildWithRbac({ actorPermissions: OWNER_KEYS });
    await service.upsertRoleMapping({ externalValue: 'Owners', internalRoleId: 'role-owner' });
    expect(roleMappings.upsert).toHaveBeenCalledWith(PROVIDER_ID, 'Owners', 'role-owner', expect.anything());
  });

  it('leaves the stored mapping unchanged when an update targets a role above the actor', async () => {
    const { service } = buildWithRbac({
      actorPermissions: ADMIN_KEYS,
      stored: [{ externalValue: 'Staff', internalRoleId: 'role-reader' }],
    });
    await expect(
      service.upsertRoleMapping({ externalValue: 'Staff', internalRoleId: 'role-billing' }),
    ).rejects.toThrow('Cannot grant permissions you do not hold: billing:manage');
    await expect(service.listRoleMappings()).resolves.toMatchObject([
      { externalValue: 'Staff', internalRoleId: 'role-reader' },
    ]);
  });

  it('replaces the stored mapping when an update targets a role the actor covers', async () => {
    const { service } = buildWithRbac({
      actorPermissions: OWNER_KEYS,
      stored: [{ externalValue: 'Staff', internalRoleId: 'role-reader' }],
    });
    await service.upsertRoleMapping({ externalValue: 'Staff', internalRoleId: 'role-billing' });
    await expect(service.listRoleMappings()).resolves.toMatchObject([
      { externalValue: 'Staff', internalRoleId: 'role-billing' },
    ]);
  });

  it('refuses a re-point of a mapping that holds a role the actor could not assign', async () => {
    const { service, roleMappings } = buildWithRbac({
      actorPermissions: ADMIN_KEYS,
      stored: [{ externalValue: 'Finance', internalRoleId: 'role-billing' }],
    });
    await expect(
      service.upsertRoleMapping({ externalValue: 'Finance', internalRoleId: 'role-reader' }),
    ).rejects.toThrow('Cannot grant permissions you do not hold: billing:manage');
    expect(roleMappings.upsert).not.toHaveBeenCalled();
    await expect(service.listRoleMappings()).resolves.toMatchObject([
      { externalValue: 'Finance', internalRoleId: 'role-billing' },
    ]);
  });

  it('refuses an Admin that re-points a mapping of an owner-capable role', async () => {
    const { service, roleMappings } = buildWithRbac({
      actorPermissions: ADMIN_KEYS,
      stored: [{ externalValue: 'Owners', internalRoleId: 'role-owner' }],
    });
    await expect(
      service.upsertRoleMapping({ externalValue: 'Owners', internalRoleId: 'role-reader' }),
    ).rejects.toThrow('Only an owner-capable identity can grant owner access');
    expect(roleMappings.upsert).not.toHaveBeenCalled();
  });

  it('lets an actor that can assign both roles re-point a mapping and logs the old and new role', async () => {
    const { service, roleMappings, logger } = buildWithRbac({
      actorPermissions: OWNER_KEYS,
      stored: [{ externalValue: 'Owners', internalRoleId: 'role-owner' }],
    });
    await service.upsertRoleMapping({ externalValue: 'Owners', internalRoleId: 'role-reader' });
    expect(roleMappings.upsert).toHaveBeenCalledWith(PROVIDER_ID, 'Owners', 'role-reader', expect.anything());
    expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('role=role-reader (was role-owner)'));
  });

  it('reads the stored mapping through the role lock transaction', async () => {
    const { service, roleMappings, lockTx } = buildWithRbac({
      actorPermissions: OWNER_KEYS,
      stored: [{ externalValue: 'Owners', internalRoleId: 'role-owner' }],
    });
    await service.upsertRoleMapping({ externalValue: ' Owners ', internalRoleId: 'role-reader' });
    expect(roleMappings.findByExternalValue).toHaveBeenCalledWith(PROVIDER_ID, 'Owners', lockTx);
  });

  it('lets an Admin change a mapping whose stored role is archived', async () => {
    const { service, roleMappings, findRole } = buildWithRbac({
      actorPermissions: ADMIN_KEYS,
      stored: [{ externalValue: 'Finance', internalRoleId: 'role-billing' }],
    });
    findRole.mockImplementation(({ where }: { where: { id: string } }) =>
      Promise.resolve(
        where.id === 'role-billing'
          ? { ...roleRow('role-billing', ['billing:manage']), archivedAt: new Date('2026-01-01') }
          : roleRow(where.id, ['member:read']),
      ),
    );
    await service.upsertRoleMapping({ externalValue: 'Finance', internalRoleId: 'role-reader' });
    expect(roleMappings.upsert).toHaveBeenCalledWith(PROVIDER_ID, 'Finance', 'role-reader', expect.anything());
  });

  it('lets an Admin change a mapping whose stored role no longer exists', async () => {
    const { service, roleMappings, findRole } = buildWithRbac({
      actorPermissions: ADMIN_KEYS,
      stored: [{ externalValue: 'Finance', internalRoleId: 'role-gone' }],
    });
    findRole.mockImplementation(({ where }: { where: { id: string } }) =>
      Promise.resolve(where.id === 'role-gone' ? null : roleRow(where.id, ['member:read'])),
    );
    await service.upsertRoleMapping({ externalValue: 'Finance', internalRoleId: 'role-reader' });
    expect(roleMappings.upsert).toHaveBeenCalledWith(PROVIDER_ID, 'Finance', 'role-reader', expect.anything());
  });

  it('rethrows a failure other than a missing role when it loads the stored role', async () => {
    const { service, roleMappings, findRole } = buildWithRbac({
      actorPermissions: ADMIN_KEYS,
      stored: [{ externalValue: 'Finance', internalRoleId: 'role-billing' }],
    });
    findRole.mockImplementation(({ where }: { where: { id: string } }) =>
      where.id === 'role-billing' ? Promise.reject(new Error('connection lost')) : Promise.resolve(roleRow(where.id, ['member:read'])),
    );
    await expect(
      service.upsertRoleMapping({ externalValue: 'Finance', internalRoleId: 'role-reader' }),
    ).rejects.toThrow('connection lost');
    expect(roleMappings.upsert).not.toHaveBeenCalled();
  });

  it('loads no second role when the mapping already holds the requested role', async () => {
    const { service, roleMappings, findRole } = buildWithRbac({
      actorPermissions: ADMIN_KEYS,
      stored: [{ externalValue: 'Readers', internalRoleId: 'role-reader' }],
    });
    await service.upsertRoleMapping({ externalValue: 'Readers', internalRoleId: 'role-reader' });
    expect(findRole).toHaveBeenCalledTimes(1);
    expect(roleMappings.upsert).toHaveBeenCalledWith(PROVIDER_ID, 'Readers', 'role-reader', expect.anything());
  });

  it('loads no stored role for a value that has no mapping yet', async () => {
    const { service, findRole } = buildWithRbac({ actorPermissions: ADMIN_KEYS });
    await service.upsertRoleMapping({ externalValue: 'Readers', internalRoleId: 'role-reader' });
    expect(findRole).toHaveBeenCalledTimes(1);
  });

  it('reads the role and writes the mapping inside the role lock of the organization', async () => {
    const { service, roleMappings, rbacLock, lockTx, transaction } = buildWithRbac({ actorPermissions: ADMIN_KEYS });
    await service.upsertRoleMapping({ externalValue: 'Readers', internalRoleId: 'role-reader' });
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(lockTx.$executeRaw).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.stringContaining(ORG_ID));
    expect(rbacLock.roleReads).toEqual([true]);
    expect(rbacLock.writes).toEqual([true]);
    expect(roleMappings.upsert).toHaveBeenCalledWith(PROVIDER_ID, 'Readers', 'role-reader', lockTx);
  });

  it('takes the role lock and writes nothing for a refused mapping', async () => {
    const { service, rbacLock, transaction } = buildWithRbac({ actorPermissions: ADMIN_KEYS });
    await expect(
      service.upsertRoleMapping({ externalValue: 'Finance', internalRoleId: 'role-billing' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(rbacLock.roleReads).toEqual([true]);
    expect(rbacLock.writes).toEqual([]);
  });

  it('404s a role of another organization before the grant check', async () => {
    const { service, roleMappings } = buildWithRbac({ actorPermissions: OWNER_KEYS });
    await expect(
      service.upsertRoleMapping({ externalValue: 'Readers', internalRoleId: 'role-foreign' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(roleMappings.upsert).not.toHaveBeenCalled();
  });
});

describe('deleteRoleMapping role assignability', () => {
  const stored = (internalRoleId: string) => [{ externalValue: 'Staff', internalRoleId }];
  const mappingId = 'mapping-Staff';

  it('refuses a caller whose permissions do not cover the mapped role, and keeps the mapping', async () => {
    const { service, roleMappings } = buildWithRbac({
      actorPermissions: ADMIN_KEYS,
      stored: stored('role-billing'),
    });
    const rejection = expect(service.deleteRoleMapping(mappingId)).rejects;
    await rejection.toBeInstanceOf(ForbiddenException);
    await rejection.toThrow('Cannot grant permissions you do not hold: billing:manage');
    expect(roleMappings.delete).not.toHaveBeenCalled();
    await expect(service.listRoleMappings()).resolves.toMatchObject([{ id: mappingId, internalRoleId: 'role-billing' }]);
  });

  it('refuses an owner-capable mapped role for a caller that is not owner-capable', async () => {
    const { service, roleMappings } = buildWithRbac({ actorPermissions: ADMIN_KEYS, stored: stored('role-owner') });
    const rejection = expect(service.deleteRoleMapping(mappingId)).rejects;
    await rejection.toBeInstanceOf(ForbiddenException);
    await rejection.toThrow('Only an owner-capable identity can grant owner access');
    expect(roleMappings.delete).not.toHaveBeenCalled();
  });

  it('lets an owner-capable caller delete a mapping to an owner-capable role', async () => {
    const { service, roleMappings, lockTx } = buildWithRbac({
      actorPermissions: OWNER_KEYS,
      stored: stored('role-owner'),
    });
    await expect(service.deleteRoleMapping(mappingId)).resolves.toEqual({ success: true });
    expect(roleMappings.delete).toHaveBeenCalledWith(mappingId, lockTx);
  });

  it('refuses every api key on delete, whatever the key scope covers', async () => {
    const scope = { organization: ['configure-sso'] };
    const { permissions } = resolveEffectiveApiKeyPermissions(scope, new Set(ADMIN_KEYS));
    for (const actorPermissions of [ADMIN_KEYS, OWNER_KEYS, [...permissions]]) {
      const { service, roleMappings, findRole, transaction, ctx } = buildWithRbac({
        actorPermissions,
        apiKeyAuth: true,
        stored: stored('role-reader'),
      });
      await expect(service.deleteRoleMapping(mappingId)).rejects.toThrow(
        'Role mappings can be changed only from a signed-in session',
      );
      expect(ctx.finalizeIntents).toHaveBeenCalledWith(['allowed-intent']);
      expect(ctx.pushIntent).toHaveBeenCalledTimes(1);
      expect(ctx.pushIntent).toHaveBeenCalledWith('organization', 'configure-sso', true);
      expect(roleMappings.findByIdForProvider).not.toHaveBeenCalled();
      expect(findRole).not.toHaveBeenCalled();
      expect(transaction).not.toHaveBeenCalled();
      expect(roleMappings.delete).not.toHaveBeenCalled();
    }
  });

  it('deletes a mapping to a role the caller could assign, under the owner lock, and writes an audit line', async () => {
    const { service, roleMappings, rbacLock, lockTx, ctx, logger } = buildWithRbac({
      actorPermissions: ADMIN_KEYS,
      stored: stored('role-reader'),
    });
    await expect(service.deleteRoleMapping(mappingId)).resolves.toEqual({ success: true });
    expect(roleMappings.findByIdForProvider).toHaveBeenLastCalledWith(mappingId, PROVIDER_ID, lockTx);
    expect(roleMappings.delete).toHaveBeenCalledWith(mappingId, lockTx);
    expect(rbacLock.writes).toEqual([true]);
    expect(ctx.buildAuditPayload).toHaveBeenCalledTimes(1);
    expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('actor=a@example.com'));
  });

  it('writes no audit line for a refused delete', async () => {
    const { service, ctx, logger } = buildWithRbac({ actorPermissions: ADMIN_KEYS, stored: stored('role-billing') });
    await expect(service.deleteRoleMapping(mappingId)).rejects.toBeInstanceOf(ForbiddenException);
    expect(ctx.buildAuditPayload).not.toHaveBeenCalled();
    expect(logger.log).not.toHaveBeenCalled();
  });

  it('deletes a mapping whose role is gone from the catalog', async () => {
    const { service, roleMappings } = buildWithRbac({
      actorPermissions: ADMIN_KEYS,
      stored: stored('role-deleted'),
    });
    await expect(service.deleteRoleMapping(mappingId)).resolves.toEqual({ success: true });
    expect(roleMappings.delete).toHaveBeenCalledTimes(1);
  });

  it('deletes a mapping whose role belongs to another organization', async () => {
    const { service, roleMappings } = buildWithRbac({ actorPermissions: ADMIN_KEYS, stored: stored('role-foreign') });
    await expect(service.deleteRoleMapping(mappingId)).resolves.toEqual({ success: true });
    expect(roleMappings.delete).toHaveBeenCalledTimes(1);
  });

  it('rethrows any other error of the role lookup and deletes nothing', async () => {
    const { service, roleMappings, findRole } = buildWithRbac({
      actorPermissions: OWNER_KEYS,
      stored: stored('role-reader'),
    });
    findRole.mockRejectedValueOnce(new Error('connection lost'));
    await expect(service.deleteRoleMapping(mappingId)).rejects.toThrow('connection lost');
    expect(roleMappings.delete).not.toHaveBeenCalled();
  });

  it('404s when the mapping is gone at the re-read under the lock', async () => {
    const { service, roleMappings, findRole } = buildWithRbac({
      actorPermissions: OWNER_KEYS,
      stored: stored('role-reader'),
    });
    roleMappings.findByIdForProvider.mockImplementationOnce(() =>
      Promise.resolve({ id: mappingId, externalValue: 'Staff', internalRoleId: 'role-reader' }),
    );
    roleMappings.findByIdForProvider.mockImplementationOnce(() => Promise.resolve(null));
    await expect(service.deleteRoleMapping(mappingId)).rejects.toBeInstanceOf(NotFoundException);
    expect(findRole).not.toHaveBeenCalled();
    expect(roleMappings.delete).not.toHaveBeenCalled();
  });

  it('checks the role that the mapping holds at the re-read, not the one seen before the lock', async () => {
    const { service, roleMappings } = buildWithRbac({ actorPermissions: ADMIN_KEYS, stored: stored('role-reader') });
    roleMappings.findByIdForProvider.mockImplementationOnce(() =>
      Promise.resolve({ id: mappingId, externalValue: 'Staff', internalRoleId: 'role-reader' }),
    );
    roleMappings.findByIdForProvider.mockImplementationOnce(() =>
      Promise.resolve({ id: mappingId, externalValue: 'Staff', internalRoleId: 'role-billing' }),
    );
    await expect(service.deleteRoleMapping(mappingId)).rejects.toThrow(
      'Cannot grant permissions you do not hold: billing:manage',
    );
    expect(roleMappings.delete).not.toHaveBeenCalled();
  });

  it('404s before any role read when the mapping does not exist', async () => {
    const { service, findRole, roleMappings } = buildWithRbac({ actorPermissions: ADMIN_KEYS });
    await expect(service.deleteRoleMapping('missing')).rejects.toBeInstanceOf(NotFoundException);
    expect(findRole).not.toHaveBeenCalled();
    expect(roleMappings.delete).not.toHaveBeenCalled();
  });

  it('refuses a caller without configure-sso before any read', async () => {
    const { service, repo, roleMappings, findRole } = buildWithRbac({
      actorPermissions: ['member:read'],
      stored: stored('role-reader'),
    });
    await expect(service.deleteRoleMapping(mappingId)).rejects.toBeInstanceOf(ForbiddenException);
    expect(roleMappings.findByIdForProvider).not.toHaveBeenCalled();
    expect(findRole).not.toHaveBeenCalled();
    expect(roleMappings.delete).not.toHaveBeenCalled();
    expect(repo.findByProviderId).not.toHaveBeenCalled();
  });
});

describe('deleteProvider', () => {
  it('returns 404 when no provider is configured', async () => {
    const { service, repo } = build();
    await expect(service.deleteProvider()).rejects.toBeInstanceOf(NotFoundException);
    expect(repo.deleteWithLinkedAccountsIfUnchanged).not.toHaveBeenCalled();
  });

  it('deletes the provider with its linked sso accounts and writes an audit line', async () => {
    const { service, repo, ctx, logger } = build({ existing: rowFixture() });
    await expect(service.deleteProvider()).resolves.toEqual({ success: true });
    expect(repo.deleteWithLinkedAccountsIfUnchanged).toHaveBeenCalledWith(rowFixture());
    expect(repo.delete).not.toHaveBeenCalled();
    expect(ctx.buildAuditPayload).toHaveBeenCalled();
    expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('actor=a@example.com'));
  });

  it('names the issuer and the domain of the removed provider in the audit line, with no secret', async () => {
    const { service, logger } = build({ existing: rowFixture() });

    await service.deleteProvider();

    const line = auditLine(logger);
    expect(line).toContain(`SSO provider ${PROVIDER_ID} deleted issuer="https://idp.example.com" domain="example.com"`);
    expect(line).toContain(`org=${ORG_ID} | actor=a@example.com (u1)`);
    expect(line).not.toContain('secret-1');
  });

  it('answers 409 and writes no audit line when the provider changed before the delete', async () => {
    const { service, repo, logger } = build({ existing: rowFixture() });
    repo.deleteWithLinkedAccountsIfUnchanged.mockResolvedValue(null);

    await expect(service.deleteProvider()).rejects.toBeInstanceOf(ConflictException);
    expect(logger.log).not.toHaveBeenCalled();
  });
});

describe('upsertProvider audit', () => {
  const NEW_ISSUER = 'https://new-idp.example.com';
  const NEW_SECRET = 'rotated-client-secret-value';
  const AUDIT_ROLES = { 'role-owner': { isOwnerCapable: true }, 'role-1': {}, 'role-basic': {} };
  const USABLE_BREAK_GLASS: BreakGlassCandidate = {
    assignedRoleId: 'role-owner',
    banned: false,
    banExpires: null,
    hasPassword: true,
  };

  it('writes an audit line on configure', async () => {
    const { service, ctx, logger } = build({ existing: rowFixture() });
    await service.upsertProvider({}, upsertDto());
    expect(ctx.buildAuditPayload).toHaveBeenCalled();
    expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('actor=a@example.com'));
  });

  it('names the changed fields, both issuer values, the organization and the actor on an issuer change', async () => {
    const { service, logger } = build({ existing: rowFixture() });

    await service.upsertProvider({}, upsertDto({ issuer: NEW_ISSUER, clientId: 'client-2', clientSecret: NEW_SECRET }));

    const line = auditLine(logger);
    expect(line).toContain(`SSO provider ${PROVIDER_ID} updated `);
    expect(changedFieldsOf(line)).toEqual(['issuer', 'clientId', 'clientSecret']);
    expect(line).toContain(`issuer="${NEW_ISSUER}" previousIssuer="https://idp.example.com"`);
    expect(line).toContain(`org=${ORG_ID} | actor=a@example.com (u1)`);
    expect(line).not.toContain('previousDomain');
  });

  it('holds no client secret, stored config or verification token in a log line of a config change', async () => {
    const { service, logger, repo } = build({ existing: rowFixture() });

    await service.upsertProvider({}, upsertDto({ issuer: NEW_ISSUER, domain: 'other-example.org', clientSecret: NEW_SECRET }));

    const written = repo.updateAndUnlinkAccountsIfUnchanged.mock.calls[0][1];
    const storedConfig = JSON.parse(written.oidcConfig ?? '');
    const lines = everyLogLine(logger).join('\n');
    expect(isEncryptedSsoClientSecret(storedConfig.clientSecret)).toBe(true);
    for (const forbidden of [
      NEW_SECRET,
      'secret-1',
      storedConfig.clientSecret,
      storedConfig.tokenEndpoint,
      'tok-1',
      written.domainVerificationToken,
    ]) {
      expect(lines).not.toContain(forbidden);
    }
  });

  it('holds both domain values on a domain change', async () => {
    const { service, logger } = build({ existing: rowFixture() });

    await service.upsertProvider({}, upsertDto({ domain: 'other-example.org', clientSecret: undefined }));

    const line = auditLine(logger);
    expect(changedFieldsOf(line)).toEqual(['domain', 'enabled']);
    expect(line).toContain('domain="other-example.org" previousDomain="example.com"');
    expect(line).not.toContain('previousIssuer');
  });

  it.each([
    ['clientId', {}, { clientId: 'client-2' }, ['clientId']],
    ['clientSecret', {}, { clientSecret: NEW_SECRET }, ['clientSecret']],
    ['exactDomain', {}, { exactDomain: true }, ['exactDomain']],
    ['rolesClaimName', {}, { rolesClaimName: 'groups' }, ['rolesClaimName']],
    ['defaultRoleId', {}, { defaultRoleId: 'role-1' }, ['defaultRoleId']],
    ['enabled', {}, { enabled: false }, ['enabled']],
    ['required', {}, { required: true }, ['required']],
    [
      'strict and breakGlassUserId',
      { required: true },
      { strict: true, breakGlassUserId: 'user-9' },
      ['strict', 'breakGlassUserId'],
    ],
    [
      'demoteOnMissingClaim',
      { rolesClaimName: 'roles', defaultRoleId: 'role-basic' },
      { demoteOnMissingClaim: true },
      ['demoteOnMissingClaim'],
    ],
  ])('names %s as the only change', async (_label, storedOverrides, change, expected) => {
    const { service, logger } = build({
      existing: rowFixture(storedOverrides),
      actorOwnerCapable: true,
      rolesById: AUDIT_ROLES,
      breakGlassCandidate: USABLE_BREAK_GLASS,
    });

    await service.upsertProvider({}, upsertDto({ clientSecret: undefined, ...change }));

    const line = auditLine(logger);
    expect(changedFieldsOf(line)).toEqual(expected);
    expect(line).not.toContain('previousIssuer');
    expect(line).not.toContain('previousDomain');
    expect(line).not.toContain(NEW_SECRET);
  });

  it('names no changed field for a save that changes nothing', async () => {
    const { service, logger } = build({ existing: rowFixture() });

    await service.upsertProvider({}, upsertDto({ clientSecret: undefined }));

    expect(changedFieldsOf(auditLine(logger))).toEqual(['none']);
  });

  it('names the issuer and the domain of a first configuration, with no secret', async () => {
    const { service, logger } = build();

    await service.upsertProvider({}, upsertDto());

    const line = auditLine(logger);
    expect(line).toContain(`SSO provider ${PROVIDER_ID} created issuer="https://idp.example.com" domain="example.com"`);
    expect(line).toContain(`org=${ORG_ID} | actor=a@example.com (u1)`);
    expect(everyLogLine(logger).join('\n')).not.toContain('secret-1');
  });

  it('quotes the issuer, so a value with a space and a quote adds no field to the line', async () => {
    const issuer = 'https://idp.example.com/a" changed=none b';
    const { service, logger } = build({ existing: rowFixture() });

    await service.upsertProvider({}, upsertDto({ issuer }));

    const line = auditLine(logger);
    expect(line).toContain(`issuer=${JSON.stringify(issuer)} previousIssuer="https://idp.example.com"`);
    expect(changedFieldsOf(line)).toEqual(['issuer']);
  });
});

describe('verifyDomain', () => {
  const unverified = () => rowFixture({ domainVerifiedAt: null });
  const RECORD = 'hydraos-sso-verification=tok-1';

  it('requires configure-sso and accepts api-key auth', async () => {
    const denied = build({ permitted: false, existing: unverified() });
    await expect(denied.service.verifyDomain()).rejects.toBeInstanceOf(ForbiddenException);
    expect(denied.resolveTxt).not.toHaveBeenCalled();
    const apiKey = build({ apiKeyAuth: true, existing: unverified() });
    await apiKey.service.verifyDomain();
    expect(apiKey.resolveTxt).toHaveBeenCalled();
    expect(apiKey.ctx.requirePermission).toHaveBeenCalledWith('organization', 'configure-sso');
  });

  it('answers 404 when no provider is configured', async () => {
    const { service, resolveTxt } = build();
    await expect(service.verifyDomain()).rejects.toBeInstanceOf(NotFoundException);
    expect(resolveTxt).not.toHaveBeenCalled();
  });

  it('queries the _hydraos-sso name and marks the domain verified when the record matches', async () => {
    const { service, repo, resolveTxt, logger } = build({ existing: unverified(), txtRecords: [[RECORD]] });
    const result = await service.verifyDomain();
    expect(resolveTxt).toHaveBeenCalledWith('_hydraos-sso.example.com');
    expect(result).toMatchObject({
      status: 'verified',
      recordName: '_hydraos-sso.example.com',
      recordValue: RECORD,
      reason: null,
      verifiedAt: expect.any(Date),
    });
    expect(repo.markDomainVerified).toHaveBeenCalledWith(PROVIDER_ID, 'example.com', 'tok-1', result.verifiedAt);
    expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('actor=a@example.com'));
  });

  it('accepts a record split into chunks among unrelated TXT records', async () => {
    const { service, repo } = build({
      existing: unverified(),
      txtRecords: [['v=spf1 -all'], ['hydraos-sso-verification=', 'tok-1']],
    });
    await expect(service.verifyDomain()).resolves.toMatchObject({ status: 'verified' });
    expect(repo.markDomainVerified).toHaveBeenCalled();
  });

  it('answers pending with the record to publish when no TXT record exists', async () => {
    const { service, repo } = build({
      existing: unverified(),
      txtError: new SsoDomainTxtLookupError('not-found', 'No TXT record exists'),
    });
    await expect(service.verifyDomain()).resolves.toMatchObject({
      status: 'pending',
      recordName: '_hydraos-sso.example.com',
      recordValue: RECORD,
      reason: expect.stringContaining('No TXT record was found'),
      verifiedAt: null,
    });
    expect(repo.markDomainVerified).not.toHaveBeenCalled();
  });

  it('answers pending when the record carries another value', async () => {
    const { service, repo } = build({ existing: unverified(), txtRecords: [['hydraos-sso-verification=other']] });
    await expect(service.verifyDomain()).resolves.toMatchObject({
      status: 'pending',
      reason: expect.stringContaining('none carries the expected value'),
    });
    expect(repo.markDomainVerified).not.toHaveBeenCalled();
  });

  it('answers failed with a reason when DNS cannot be queried, without echoing the raw error', async () => {
    const { service, repo, logger } = build({
      existing: unverified(),
      txtError: new SsoDomainTxtLookupError('unavailable', 'The DNS lookup timed out'),
    });
    await expect(service.verifyDomain()).resolves.toMatchObject({
      status: 'failed',
      reason: 'The DNS lookup timed out. Try again shortly.',
    });
    expect(repo.markDomainVerified).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalled();
  });

  it('treats an unexpected resolver error as failed with a generic reason', async () => {
    const { service } = build({ existing: unverified(), txtError: new Error('boom: secret detail') });
    const result = await service.verifyDomain();
    expect(result).toMatchObject({ status: 'failed' });
    expect(result.reason).not.toContain('secret detail');
  });

  it('is idempotent for an already verified domain and makes no DNS call', async () => {
    const { service, resolveTxt, repo } = build({ existing: rowFixture() });
    await expect(service.verifyDomain()).resolves.toMatchObject({
      status: 'verified',
      verifiedAt: new Date('2026-01-01'),
    });
    expect(resolveTxt).not.toHaveBeenCalled();
    expect(repo.markDomainVerified).not.toHaveBeenCalled();
  });

  it('maps losing a concurrent verification race to 409', async () => {
    const { service, repo } = build({ existing: unverified(), txtRecords: [[RECORD]] });
    repo.markDomainVerified.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed on the fields: (`domain`)', {
        code: 'P2002',
        clientVersion: 'test',
      }),
    );
    await expect(service.verifyDomain()).rejects.toBeInstanceOf(ConflictException);
  });

  it('refuses verification when the domain/token changed (or the provider was deleted) between the read and the write', async () => {
    // Simulates a concurrent upsertProvider changing domain/token between the DNS read and the write.
    const { service, repo } = build({ existing: unverified(), txtRecords: [[RECORD]] });
    repo.markDomainVerified.mockResolvedValue(0);
    await expect(service.verifyDomain()).rejects.toBeInstanceOf(ConflictException);
    await expect(service.verifyDomain()).rejects.toThrow('The provider changed while verifying; try again');
    expect(repo.markDomainVerified).toHaveBeenCalledWith(PROVIDER_ID, 'example.com', 'tok-1', expect.any(Date));
  });

  it('re-verifies a provider displaced by another organization', async () => {
    const displaced = rowFixture({ domainVerifiedAt: null, domainSupersededAt: new Date('2026-02-01') });
    const { service, repo } = build({ existing: displaced, txtRecords: [[RECORD]] });
    await expect(service.verifyDomain()).resolves.toMatchObject({ status: 'verified' });
    expect(repo.markDomainVerified).toHaveBeenCalled();
  });
});

describe('testConnection', () => {
  it('requires configure-sso and accepts api-key auth', async () => {
    const denied = build({ permitted: false, existing: rowFixture() });
    await expect(denied.service.testConnection()).rejects.toBeInstanceOf(ForbiddenException);
    expect(denied.discover).not.toHaveBeenCalled();

    const apiKey = build({ apiKeyAuth: true, existing: rowFixture() });
    await apiKey.service.testConnection();
    expect(apiKey.discover).toHaveBeenCalled();
  });

  it('counts the test on the connection-test budget of the organization', async () => {
    const { service, discoveryBudget } = build({ existing: rowFixture() });

    await service.testConnection();

    expect(discoveryBudget.consume).toHaveBeenCalledWith(ORG_ID, 'u1', 'connection-test');
  });

  it('counts the test on the connection-test request budget before any lookup', async () => {
    const { service, writeThrottle, repo, discoveryBudget } = build({ existing: rowFixture() });

    await service.testConnection();

    expect(writeThrottle.consume).toHaveBeenCalledWith(ORG_ID, 'u1', 'connection-test', expect.any(Function));
    const [consumedAt] = writeThrottle.consume.mock.invocationCallOrder;
    expect(consumedAt).toBeLessThan(repo.findByProviderId.mock.invocationCallOrder[0] ?? Infinity);
    expect(consumedAt).toBeLessThan(discoveryBudget.consume.mock.invocationCallOrder[0] ?? Infinity);
  });

  it('counts nothing when the caller lacks configure-sso', async () => {
    const { service, writeThrottle } = build({ permitted: false, existing: rowFixture() });

    await expect(service.testConnection()).rejects.toBeInstanceOf(ForbiddenException);

    expect(writeThrottle.consume).not.toHaveBeenCalled();
  });

  it('answers the refusal of the request budget before any lookup of the provider', async () => {
    const { service, writeThrottle, repo, discover } = build({ existing: rowFixture() });
    writeThrottle.consume.mockRejectedValue(new ThrottlerException());

    await expect(service.testConnection()).rejects.toBeInstanceOf(ThrottlerException);

    expect(repo.findByProviderId).not.toHaveBeenCalled();
    expect(discover).not.toHaveBeenCalled();
  });

  it('answers 404 when no provider is configured', async () => {
    const { service, discover } = build();
    await expect(service.testConnection()).rejects.toBeInstanceOf(NotFoundException);
    expect(discover).not.toHaveBeenCalled();
  });

  it('live re-checks discovery (never cached) and reports ok with overallStatus ok when everything is healthy', async () => {
    const { service, discover } = build({
      existing: rowFixture({ rolesClaimName: null }),
    });

    const result = await service.testConnection();

    expect(discover).toHaveBeenCalledWith('https://idp.example.com');
    expect(result.discovery).toEqual({ ok: true, error: null });
    expect(result.overallStatus).toBe('ok');
  });

  it('reports discovery failure without throwing, and overallStatus discovery-failed', async () => {
    const { service } = build({
      existing: rowFixture(),
      discoveryError: new Error('getaddrinfo ENOTFOUND idp'),
    });

    const result = await service.testConnection();

    expect(result.discovery.ok).toBe(false);
    expect(result.discovery.error).toContain('The issuer could not be verified.');
    expect(result.overallStatus).toBe('discovery-failed');
  });

  it('reports the Entra multi-tenant placeholder issuer as a discovery failure without calling discovery', async () => {
    const { service, discover } = build({
      existing: rowFixture({ issuer: 'https://login.microsoftonline.com/common/v2.0' }),
    });

    const result = await service.testConnection();

    expect(discover).not.toHaveBeenCalled();
    expect(result.discovery).toEqual({ ok: false, error: ENTRA_MULTI_TENANT_ISSUER_MESSAGE });
    expect(result.overallStatus).toBe('discovery-failed');
  });

  it('reports role-mapping not-configured when no claim name is set', async () => {
    const { service } = build({ existing: rowFixture({ rolesClaimName: null }), mappings: [] });
    const result = await service.testConnection();
    expect(result.roleMapping).toMatchObject({
      claimNameConfigured: false,
      mappingCount: 0,
      status: 'not-configured',
      lastVerifiedAt: null,
      lastResolvedRoleName: null,
    });
  });

  it('reports role-mapping not-configured when a claim name is set but no mappings exist yet', async () => {
    const { service } = build({ existing: rowFixture({ rolesClaimName: 'roles' }), mappings: [] });
    const result = await service.testConnection();
    expect(result.roleMapping).toMatchObject({ claimNameConfigured: true, mappingCount: 0, status: 'not-configured' });
  });

  it('reports configured-untested when mappings exist but no resolution has ever succeeded', async () => {
    const { service } = build({
      existing: rowFixture({ rolesClaimName: 'roles', lastRoleSyncVerifiedAt: null }),
      mappings: [{ id: 'm1', internalRoleId: 'role-admin' }],
      rolesById: { 'role-admin': { isOwnerCapable: false } },
    });
    const result = await service.testConnection();
    expect(result.roleMapping).toMatchObject({ claimNameConfigured: true, mappingCount: 1, status: 'configured-untested' });
  });

  it('reports configured-and-verified with the last verified timestamp and resolved role name', async () => {
    const verifiedAt = new Date('2026-03-01');
    const { service } = build({
      existing: rowFixture({
        rolesClaimName: 'roles',
        lastRoleSyncVerifiedAt: verifiedAt,
        lastRoleSyncClaimValue: 'Admin',
        lastRoleSyncResolvedRoleId: 'role-admin',
      }),
      mappings: [{ id: 'm1', internalRoleId: 'role-admin' }],
      rolesById: { 'role-admin': { isOwnerCapable: false, name: 'Admin' } },
    });

    const result = await service.testConnection();

    expect(result.roleMapping).toMatchObject({
      status: 'configured-and-verified',
      lastVerifiedAt: verifiedAt,
      lastResolvedRoleName: 'Admin',
    });
  });

  it('never returns the raw claim value in the response', async () => {
    const { service } = build({
      existing: rowFixture({
        rolesClaimName: 'roles',
        lastRoleSyncVerifiedAt: new Date('2026-03-01'),
        lastRoleSyncClaimValue: 'super-secret-claim-value',
        lastRoleSyncResolvedRoleId: 'role-admin',
      }),
      mappings: [{ id: 'm1', internalRoleId: 'role-admin' }],
      rolesById: { 'role-admin': { name: 'Admin' } },
    });

    const result = await service.testConnection();

    expect(JSON.stringify(result)).not.toContain('super-secret-claim-value');
  });

  it('reports hasOwnerCapableMapping without failing the overall status when a mapping targets an owner-capable role', async () => {
    const { service } = build({
      existing: rowFixture({ rolesClaimName: 'roles' }),
      mappings: [
        { id: 'm1', internalRoleId: 'role-admin' },
        { id: 'm2', internalRoleId: 'role-owner' },
      ],
      rolesById: { 'role-admin': { isOwnerCapable: false }, 'role-owner': { isOwnerCapable: true } },
    });

    const result = await service.testConnection();

    expect(result.roleMapping.hasOwnerCapableMapping).toBe(true);
    expect(result.overallStatus).toBe('ok');
  });

  it('tolerates a mapping that points at a role no longer visible in the catalog', async () => {
    const { service } = build({
      existing: rowFixture({ rolesClaimName: 'roles' }),
      mappings: [{ id: 'm1', internalRoleId: 'role-gone' }],
      rolesById: { 'role-gone': 'not-found' },
    });

    const result = await service.testConnection();

    expect(result.roleMapping.hasOwnerCapableMapping).toBe(false);
    expect(result.overallStatus).toBe('ok');
  });

  it('null lastResolvedRoleName when the previously resolved role no longer exists', async () => {
    const { service } = build({
      existing: rowFixture({
        rolesClaimName: 'roles',
        lastRoleSyncVerifiedAt: new Date('2026-03-01'),
        lastRoleSyncResolvedRoleId: 'role-gone',
      }),
      mappings: [{ id: 'm1', internalRoleId: 'role-admin' }],
      rolesById: { 'role-admin': {}, 'role-gone': 'not-found' },
    });

    const result = await service.testConnection();

    expect(result.roleMapping.lastResolvedRoleName).toBeNull();
  });

  it('discovery-failed takes priority over overallStatus even when role mapping is otherwise invalid', async () => {
    const { service } = build({
      existing: rowFixture({ rolesClaimName: 'roles' }),
      discoveryError: new Error('unreachable'),
      mappings: [{ id: 'm1', internalRoleId: 'role-owner' }],
      rolesById: { 'role-owner': { isOwnerCapable: true } },
    });

    const result = await service.testConnection();

    expect(result.overallStatus).toBe('discovery-failed');
  });
});

describe('upsertProvider while a role mapping grants an owner-capable role', () => {
  const ownerMapped = (actorOwnerCapable: boolean) =>
    build({
      existing: rowFixture(),
      mappings: [{ id: 'm1', internalRoleId: 'role-owner' }],
      rolesById: { 'role-owner': { isOwnerCapable: true } },
      actorOwnerCapable,
    });

  it('rejects an issuer change from a non-owner-capable actor before touching the row', async () => {
    const { service, repo } = ownerMapped(false);
    await expect(
      service.upsertProvider({}, upsertDto({ issuer: 'https://other-idp.example.com' })),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(repo.updateIfUnchanged).not.toHaveBeenCalled();
    expect(repo.updateAndUnlinkAccountsIfUnchanged).not.toHaveBeenCalled();
  });

  it('rejects a client credential change from a non-owner-capable actor', async () => {
    const { service, repo } = ownerMapped(false);
    await expect(service.upsertProvider({}, upsertDto({ clientSecret: 'rotated' }))).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(repo.updateIfUnchanged).not.toHaveBeenCalled();
  });

  it('still lets a non-owner-capable actor toggle enabled and required', async () => {
    const { service, repo } = ownerMapped(false);
    await service.upsertProvider({}, upsertDto({ enabled: false }));
    expect(repo.updateIfUnchanged).toHaveBeenCalled();
  });

  it('lets an owner-capable actor change the issuer', async () => {
    const { service, repo } = ownerMapped(true);
    await service.upsertProvider({}, upsertDto({ issuer: 'https://new-idp.example.com' }));
    expect(repo.updateAndUnlinkAccountsIfUnchanged).toHaveBeenCalledTimes(1);
    expect(repo.updateIfUnchanged).not.toHaveBeenCalled();
  });
});

describe('upsertProvider exactDomain and defaultRoleId', () => {
  const DEFAULT_ROLE_GUARD_MESSAGE =
    'Only a member who can assign the SSO default role can change the identity provider, client credentials, domain, domain match mode, or roles claim';
  const expectNoWrite = (repo: ReturnType<typeof build>['repo']) => {
    expect(repo.updateIfUnchanged).not.toHaveBeenCalled();
    expect(repo.scopeRegistered).not.toHaveBeenCalled();
    expect(repo.updateAndUnlinkAccountsIfUnchanged).not.toHaveBeenCalled();
    expect(repo.create).not.toHaveBeenCalled();
  };

  it('stores both values on the first configuration under a session', async () => {
    const { service, repo } = build();
    await service.upsertProvider({}, upsertDto({ exactDomain: true, defaultRoleId: 'role-1' }));
    expect(repo.scopeRegistered.mock.calls[0][1]).toMatchObject({ exactDomain: true, defaultRoleId: 'role-1' });
  });

  it('stores both values on the first configuration under an api key', async () => {
    const { service, repo } = build({ apiKeyAuth: true });
    await service.upsertProvider({}, upsertDto({ exactDomain: true, defaultRoleId: 'role-1' }));
    expect(repo.create.mock.calls[0][0]).toMatchObject({ exactDomain: true, defaultRoleId: 'role-1' });
  });

  it('stores both values on an update', async () => {
    const { service, repo } = build({ existing: rowFixture() });
    await service.upsertProvider({}, upsertDto({ exactDomain: true, defaultRoleId: 'role-1' }));
    expect(repo.updateIfUnchanged.mock.calls[0][1]).toMatchObject({ exactDomain: true, defaultRoleId: 'role-1' });
  });

  it('keeps the stored values when the body omits both fields', async () => {
    const { service, repo, rbac } = build({ existing: rowFixture({ exactDomain: true, defaultRoleId: 'role-1' }) });
    await service.upsertProvider({}, upsertDto());
    expect(repo.updateIfUnchanged.mock.calls[0][1]).toMatchObject({ exactDomain: true, defaultRoleId: 'role-1' });
    expect(rbac.getRoleById).not.toHaveBeenCalled();
    expect(rbac.assertRoleAssignableBy).not.toHaveBeenCalled();
  });

  it('defaults to a suffix match and no default role on a first configuration that omits both fields', async () => {
    const { service, repo } = build({ apiKeyAuth: true });
    await service.upsertProvider({}, upsertDto());
    expect(repo.create.mock.calls[0][0]).toMatchObject({ exactDomain: false, defaultRoleId: null });
  });

  it('clears the default role on null with no role lookup', async () => {
    const { service, repo, rbac } = build({ existing: rowFixture({ defaultRoleId: 'role-1' }), assignable: false });
    await service.upsertProvider({}, upsertDto({ defaultRoleId: null }));
    expect(repo.updateIfUnchanged.mock.calls[0][1]).toMatchObject({ defaultRoleId: null });
    expect(rbac.getRoleById).not.toHaveBeenCalled();
    expect(rbac.assertRoleAssignableBy).not.toHaveBeenCalled();
  });

  it('answers 400 when defaultRoleId names no role of the organization', async () => {
    const { service, repo, rbac } = build({ existing: rowFixture(), rolesById: {} });
    const rejection = expect(service.upsertProvider({}, upsertDto({ defaultRoleId: 'role-of-another-org' }))).rejects;
    await rejection.toBeInstanceOf(BadRequestException);
    await rejection.toThrow('defaultRoleId does not name a role of this organization');
    expect(rbac.getRoleById).toHaveBeenCalledWith('role-of-another-org', ORG_ID);
    expectNoWrite(repo);
  });

  it('checks a changed default role with the shared rule and writes nothing when the rule refuses', async () => {
    const actorPermissions = new Set(['organization:configure-sso']);
    const { service, repo, rbac } = build({ existing: rowFixture(), assignable: false, actorPermissions });
    await expect(service.upsertProvider({}, upsertDto({ defaultRoleId: 'role-1' }))).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(rbac.assertRoleAssignableBy).toHaveBeenCalledTimes(1);
    expect(rbac.assertRoleAssignableBy.mock.calls[0]).toEqual([
      expect.objectContaining({ id: 'role-1' }),
      actorPermissions,
    ]);
    expectNoWrite(repo);
  });

  it('checks a default role on the first configuration and registers nothing when the rule refuses', async () => {
    const { service, repo, registerSSOProvider, discover } = build({ assignable: false });
    await expect(service.upsertProvider({}, upsertDto({ defaultRoleId: 'role-1' }))).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(registerSSOProvider).not.toHaveBeenCalled();
    expect(discover).not.toHaveBeenCalled();
    expectNoWrite(repo);
  });

  it('does not check an unchanged default role', async () => {
    const { service, repo, rbac } = build({ existing: rowFixture({ defaultRoleId: 'role-1' }), assignable: false });
    await expect(
      service.upsertProvider({}, upsertDto({ defaultRoleId: 'role-1', enabled: false })),
    ).resolves.toMatchObject({ defaultRoleId: 'role-1' });
    expect(rbac.assertRoleAssignableBy).not.toHaveBeenCalled();
    expect(rbac.canAssignRoleBy).not.toHaveBeenCalled();
    expect(repo.updateIfUnchanged).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['issuer', { issuer: 'https://attacker-idp.example.com' }],
    ['client id', { clientId: 'attacker-client' }],
    ['client secret', { clientSecret: 'attacker-secret' }],
    ['domain', { domain: 'attacker.example.com' }],
    ['roles claim', { rolesClaimName: 'groups' }],
    ['domain match mode', { exactDomain: true }],
  ])('refuses a change of the %s when the caller cannot assign the stored default role', async (_label, change) => {
    const { service, repo, discover } = build({
      existing: rowFixture({ defaultRoleId: 'role-1' }),
      assignable: false,
    });
    const rejection = expect(service.upsertProvider({}, upsertDto(change))).rejects;
    await rejection.toBeInstanceOf(ForbiddenException);
    await rejection.toThrow(DEFAULT_ROLE_GUARD_MESSAGE);
    expectNoWrite(repo);
    expect(discover).not.toHaveBeenCalled();
  });

  it('refuses an issuer change when the stored default role is gone from the catalog', async () => {
    const { service, repo } = build({
      existing: rowFixture({ defaultRoleId: 'role-gone' }),
      rolesById: { 'role-gone': 'not-found' },
    });
    await expect(
      service.upsertProvider({}, upsertDto({ issuer: 'https://new-idp.example.com' })),
    ).rejects.toThrow(DEFAULT_ROLE_GUARD_MESSAGE);
    expectNoWrite(repo);
  });

  it('lets a caller who cannot assign the stored default role change the issuer when the same request clears the role', async () => {
    const { service, repo } = build({ existing: rowFixture({ defaultRoleId: 'role-1' }), assignable: false });
    await service.upsertProvider({}, upsertDto({ issuer: 'https://new-idp.example.com', defaultRoleId: null }));
    expect(repo.updateAndUnlinkAccountsIfUnchanged.mock.calls[0][1]).toMatchObject({
      issuer: 'https://new-idp.example.com',
      defaultRoleId: null,
    });
  });

  it('lets a caller who can assign the stored default role change the issuer and keeps the role', async () => {
    const { service, repo, rbac } = build({ existing: rowFixture({ defaultRoleId: 'role-1' }) });
    await service.upsertProvider({}, upsertDto({ issuer: 'https://new-idp.example.com' }));
    expect(rbac.canAssignRoleBy).toHaveBeenCalledTimes(1);
    expect(repo.updateAndUnlinkAccountsIfUnchanged.mock.calls[0][1]).toMatchObject({ defaultRoleId: 'role-1' });
  });

  it('runs the owner guard for owner-capable mappings on a change of exactDomain', async () => {
    const { service, repo } = build({
      existing: rowFixture(),
      mappings: [{ id: 'm1', internalRoleId: 'role-owner' }],
      rolesById: { 'role-owner': { isOwnerCapable: true } },
      actorOwnerCapable: false,
    });
    await expect(service.upsertProvider({}, upsertDto({ exactDomain: true }))).rejects.toThrow(
      'domain match mode, or roles claim while a role mapping grants an owner-capable role',
    );
    expectNoWrite(repo);
  });

  it('returns exactDomain and defaultRoleId in the response', async () => {
    const { service } = build({ existing: rowFixture({ exactDomain: true, defaultRoleId: 'role-1' }) });
    await expect(service.getProvider()).resolves.toMatchObject({ exactDomain: true, defaultRoleId: 'role-1' });
    await expect(service.upsertProvider({}, upsertDto({ exactDomain: false, defaultRoleId: null }))).resolves.toMatchObject(
      { exactDomain: false, defaultRoleId: null },
    );
  });

  it('writes both values in the audit log line', async () => {
    const { service, logger } = build({ existing: rowFixture() });
    await service.upsertProvider({}, upsertDto({ exactDomain: true, defaultRoleId: 'role-1' }));
    expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('exactDomain=true'));
    expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('defaultRole=role-1'));
  });

  it('does not reset the domain verification on a change of exactDomain', async () => {
    const { service, repo, discover } = build({ existing: rowFixture() });
    await expect(service.upsertProvider({}, upsertDto({ exactDomain: true }))).resolves.toMatchObject({
      enabled: true,
      domainVerification: { status: 'verified' },
    });
    expect(repo.updateIfUnchanged).toHaveBeenCalledTimes(1);
    expect('domainVerifiedAt' in repo.updateIfUnchanged.mock.calls[0][1]).toBe(false);
    expect(repo.updateAndUnlinkAccountsIfUnchanged).not.toHaveBeenCalled();
    expect(discover).not.toHaveBeenCalled();
  });
});

describe('upsertProvider default role against the shared grant rule', () => {
  const catalog = [
    { resource: 'organization', action: 'configure-sso', description: '', audit: 'mutating' as const },
    { resource: 'device', action: 'read', description: '', audit: 'read-only' as const },
    { resource: 'device', action: 'write', description: '', audit: 'mutating' as const },
  ];
  const roleRow = (id: string, keys: string[]) => ({
    id,
    name: id,
    slug: id,
    isSystem: false,
    organizationId: ORG_ID,
    archivedAt: null,
    rolePermissions: keys.map((key) => {
      const [resource, action] = key.split(':');
      return { permission: { resource, action } };
    }),
    _count: { members: 0, invitations: 0 },
  });
  const roles = [
    roleRow('role-reader', ['device:read']),
    roleRow('role-writer', ['device:read', 'device:write']),
    roleRow('role-owner', ['organization:configure-sso', 'device:read', 'device:write']),
  ];
  const realRbac = () =>
    new RbacService(
      {
        organizationMemberRole: {
          findUnique: vi.fn(({ where }: { where: { id: string } }) =>
            Promise.resolve(roles.find((role) => role.id === where.id) ?? null),
          ),
        },
      } as never,
      { permissions: catalog, systemRoles: [] },
    );
  const IDENTITY_KEYS = ['organization:configure-sso', 'organization:manage-identity-provider'];
  const ADMIN = new Set([...IDENTITY_KEYS, 'device:read']);
  const OWNER = new Set([...IDENTITY_KEYS, 'device:read', 'device:write']);
  const expectNoWrite = (repo: ReturnType<typeof build>['repo']) => {
    expect(repo.updateIfUnchanged).not.toHaveBeenCalled();
    expect(repo.scopeRegistered).not.toHaveBeenCalled();
    expect(repo.updateAndUnlinkAccountsIfUnchanged).not.toHaveBeenCalled();
    expect(repo.create).not.toHaveBeenCalled();
  };

  it('accepts a default role whose permissions the caller holds', async () => {
    const { service, repo } = build({ existing: rowFixture(), rbacService: realRbac(), actorPermissions: ADMIN });
    await service.upsertProvider({}, upsertDto({ defaultRoleId: 'role-reader' }));
    expect(repo.updateIfUnchanged.mock.calls[0][1]).toMatchObject({ defaultRoleId: 'role-reader' });
  });

  it('refuses a default role with a permission the caller does not hold', async () => {
    const { service, repo } = build({ existing: rowFixture(), rbacService: realRbac(), actorPermissions: ADMIN });
    const rejection = expect(service.upsertProvider({}, upsertDto({ defaultRoleId: 'role-writer' }))).rejects;
    await rejection.toBeInstanceOf(ForbiddenException);
    await rejection.toThrow('device:write');
    expectNoWrite(repo);
  });

  it('refuses an owner-capable default role even from an owner-capable caller', async () => {
    const { service, repo } = build({ existing: rowFixture(), rbacService: realRbac(), actorPermissions: OWNER });
    const rejection = expect(service.upsertProvider({}, upsertDto({ defaultRoleId: 'role-owner' }))).rejects;
    await rejection.toBeInstanceOf(ForbiddenException);
    await rejection.toThrow('Owner-capable roles require the dedicated owner-management flow');
    expectNoWrite(repo);
  });

  it('answers 400 for a role id that is not in the catalog of the organization', async () => {
    const { service, repo } = build({ existing: rowFixture(), rbacService: realRbac(), actorPermissions: OWNER });
    await expect(service.upsertProvider({}, upsertDto({ defaultRoleId: 'role-unknown' }))).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expectNoWrite(repo);
  });

  it.each([
    ['issuer', { issuer: 'https://attacker-idp.example.com' }],
    ['client id', { clientId: 'attacker-client' }],
    ['domain', { domain: 'attacker.example.com' }],
  ])(
    'refuses a change of the %s from a caller who cannot assign the stored default role',
    async (_label, change) => {
      const { service, repo, discover } = build({
        existing: rowFixture({ defaultRoleId: 'role-writer' }),
        rbacService: realRbac(),
        actorPermissions: ADMIN,
      });
      await expect(service.upsertProvider({}, upsertDto(change))).rejects.toBeInstanceOf(ForbiddenException);
      expectNoWrite(repo);
      expect(discover).not.toHaveBeenCalled();
    },
  );

  it('lets a caller who holds the permissions of the stored default role change the issuer', async () => {
    const { service, repo } = build({
      existing: rowFixture({ defaultRoleId: 'role-writer' }),
      rbacService: realRbac(),
      actorPermissions: OWNER,
    });
    await service.upsertProvider({}, upsertDto({ issuer: 'https://new-idp.example.com' }));
    expect(repo.updateAndUnlinkAccountsIfUnchanged).toHaveBeenCalledTimes(1);
  });
});

const realCatalog = () => {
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
  const organizationMemberRole = {
    findMany: vi.fn().mockResolvedValue(systemRoles),
    findUnique: vi.fn(({ where }: { where: { id: string } }) =>
      Promise.resolve(systemRoles.find((role) => role.id === where.id) ?? null),
    ),
  };
  const lockTx = { $executeRaw: vi.fn().mockResolvedValue(1), organizationMemberRole };
  const rbacPrisma = {
    $transaction: vi.fn((action: (tx: typeof lockTx) => Promise<unknown>) => action(lockTx)),
    organizationMemberRole,
  };
  return new RbacService(rbacPrisma as never, {
    permissions: MAIN_APP_PERMISSIONS,
    systemRoles: MAIN_APP_SYSTEM_ROLES,
  });
};

const IDENTITY_PROVIDER_KEY = 'organization:manage-identity-provider';
const systemRoleKeys = (slug: string) => MAIN_APP_SYSTEM_ROLES.find((role) => role.slug === slug)?.permissions ?? [];
const OWNER_SESSION = systemRoleKeys('owner');
const ADMIN_SESSION = systemRoleKeys('admin');
const BOTH_KEYS_ROLE = [...ADMIN_SESSION, IDENTITY_PROVIDER_KEY];
const keyPermissions = (scope: Record<string, string[]>, rolePermissions: readonly string[]) => [
  ...resolveEffectiveApiKeyPermissions(scope, new Set(rolePermissions)).permissions,
];

describe('upsertProvider and deleteProvider identity provider permission', () => {
  const asActor = (actorPermissions: readonly string[], opts: Parameters<typeof build>[0] = {}) =>
    build({ ...opts, actorPermissions, rbacService: realCatalog() });
  const mappingTo = (internalRoleId: string) => [
    {
      id: 'm1',
      externalValue: 'Staff',
      internalRoleId,
      internalRole: { name: internalRoleId },
      createdAt: new Date('2026-01-01'),
      updatedAt: new Date('2026-01-02'),
    },
  ];
  const OTHER_ISSUER = { issuer: 'https://other-idp.example.com' };
  const CONFIG_CHANGES: [string, Record<string, unknown>][] = [
    ['issuer', OTHER_ISSUER],
    ['domain', { domain: 'other.example.com' }],
    ['client id', { clientId: 'client-2' }],
    ['client secret', { clientSecret: 'rotated' }],
    ['roles claim', { rolesClaimName: 'groups' }],
  ];
  const OPTION_CHANGES: [string, Record<string, unknown>][] = [
    ['domain match mode', { exactDomain: true }],
    ['default role', { defaultRoleId: 'role-reader' }],
  ];
  const expectNoProviderWrite = ({ repo, discover, registerSSOProvider }: ReturnType<typeof build>) => {
    expect(discover).not.toHaveBeenCalled();
    expect(registerSSOProvider).not.toHaveBeenCalled();
    expect(repo.create).not.toHaveBeenCalled();
    expect(repo.scopeRegistered).not.toHaveBeenCalled();
    expect(repo.update).not.toHaveBeenCalled();
    expect(repo.updateIfUnchanged).not.toHaveBeenCalled();
    expect(repo.updateAndUnlinkAccountsIfUnchanged).not.toHaveBeenCalled();
    expect(repo.delete).not.toHaveBeenCalled();
    expect(repo.deleteWithLinkedAccountsIfUnchanged).not.toHaveBeenCalled();
    expect(repo.markDomainVerified).not.toHaveBeenCalled();
  };
  const unverified = () => rowFixture({ domainVerifiedAt: null, enabled: false });
  const strictProvider = () => rowFixture({ required: true, strict: true, breakGlassUserId: 'user-9' });
  const PROOF = [['hydraos-sso-verification=tok-1']];

  it('is held by the Owner system role and not by the Admin system role', () => {
    expect(OWNER_SESSION).toContain(IDENTITY_PROVIDER_KEY);
    expect(ADMIN_SESSION).toContain('organization:configure-sso');
    expect(ADMIN_SESSION).not.toContain(IDENTITY_PROVIDER_KEY);
  });

  it('refuses a create by an Admin before discovery and before any write', async () => {
    const built = asActor(ADMIN_SESSION);
    await expect(built.service.upsertProvider({ cookie: 'session' }, upsertDto())).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(built.ctx.requirePermission).toHaveBeenLastCalledWith('organization', 'manage-identity-provider');
    expectNoProviderWrite(built);
    expect(built.ctx.buildAuditPayload).not.toHaveBeenCalled();
  });

  it('refuses a create by an Admin before it looks at the client secret', async () => {
    const built = asActor(ADMIN_SESSION);
    await expect(built.service.upsertProvider({}, upsertDto({ clientSecret: undefined }))).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expectNoProviderWrite(built);
  });

  it.each([
    ['no role mapping', []],
    ['a role mapping to the Admin role', mappingTo('role-admin')],
    ['a role mapping to the Owner role', mappingTo('role-owner')],
  ])('refuses an issuer change by an Admin with %s, before the mappings are read', async (_label, mappings) => {
    const built = asActor(ADMIN_SESSION, { existing: rowFixture(), mappings });
    await expect(built.service.upsertProvider({}, upsertDto(OTHER_ISSUER))).rejects.toThrow('missing permission');
    expect(built.ctx.requirePermission).toHaveBeenLastCalledWith('organization', 'manage-identity-provider');
    expect(built.roleMappings.findAllForProvider).not.toHaveBeenCalled();
    expectNoProviderWrite(built);
  });

  it.each(CONFIG_CHANGES)('refuses a change of the %s by an Admin', async (_label, change) => {
    const built = asActor(ADMIN_SESSION, { existing: rowFixture() });
    await expect(built.service.upsertProvider({}, upsertDto(change))).rejects.toBeInstanceOf(ForbiddenException);
    expectNoProviderWrite(built);
    expect(built.ctx.buildAuditPayload).not.toHaveBeenCalled();
  });

  it.each(OPTION_CHANGES)(
    'refuses a change of the %s by an Admin with no client secret in the body',
    async (_label, change) => {
      const built = asActor(ADMIN_SESSION, { existing: rowFixture() });
      await expect(
        built.service.upsertProvider({}, upsertDto({ ...change, clientSecret: undefined })),
      ).rejects.toThrow('missing permission');
      expect(built.ctx.requirePermission).toHaveBeenLastCalledWith('organization', 'manage-identity-provider');
      expectNoProviderWrite(built);
    },
  );

  it.each(OPTION_CHANGES)(
    'lets an Owner change the %s with no client secret in the body',
    async (_label, change) => {
      const { service, repo, discover } = asActor(OWNER_SESSION, { existing: rowFixture() });
      await service.upsertProvider({}, upsertDto({ ...change, clientSecret: undefined }));
      expect(repo.updateIfUnchanged).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ providerId: PROVIDER_ID }),
        expect.objectContaining(change),
      );
      expect(discover).not.toHaveBeenCalled();
    },
  );

  it('refuses a delete by an Admin before any read', async () => {
    const built = asActor(ADMIN_SESSION, { existing: rowFixture() });
    await expect(built.service.deleteProvider()).rejects.toBeInstanceOf(ForbiddenException);
    expect(built.ctx.requirePermission).toHaveBeenLastCalledWith('organization', 'manage-identity-provider');
    expect(built.repo.findByProviderId).not.toHaveBeenCalled();
    expectNoProviderWrite(built);
  });

  it.each([
    ['turn sign-in off', rowFixture(), { enabled: false }],
    ['require SSO with no enabled in the body', rowFixture(), { required: true }],
    ['require SSO with enabled restated on a provider that is on', rowFixture(), { enabled: true, required: true }],
    ['stop requiring SSO', rowFixture({ required: true }), { required: false }],
  ])('lets an Admin %s with no client secret in the body', async (_label, existing, flags) => {
    const { service, repo, discover, ctx } = asActor(ADMIN_SESSION, { existing });
    await service.upsertProvider({}, upsertDto({ ...flags, clientSecret: undefined }));
    expect(repo.updateIfUnchanged).toHaveBeenCalledWith(existing, expect.objectContaining(flags));
    expect(discover).not.toHaveBeenCalled();
    expect(ctx.requirePermission).not.toHaveBeenCalledWith('organization', 'manage-identity-provider');
  });

  it('refuses an Admin who turns sign-in on for a verified provider that is off', async () => {
    const built = asActor(ADMIN_SESSION, { existing: rowFixture({ enabled: false }) });
    await expect(
      built.service.upsertProvider({}, upsertDto({ enabled: true, clientSecret: undefined })),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(built.ctx.requirePermission).toHaveBeenLastCalledWith('organization', 'manage-identity-provider');
    expectNoProviderWrite(built);
  });

  it('answers 400, not 403, when an Admin turns sign-in on for a provider with no domain proof', async () => {
    const built = asActor(ADMIN_SESSION, { existing: unverified() });
    await expect(
      built.service.upsertProvider({}, upsertDto({ enabled: true, clientSecret: undefined })),
    ).rejects.toBeInstanceOf(BadRequestException);
    expectNoProviderWrite(built);
  });

  it('refuses a key scoped to configure-sso alone that turns sign-in on', async () => {
    const actor = keyPermissions({ organization: ['configure-sso'] }, ADMIN_SESSION);
    const built = asActor(actor, { apiKeyAuth: true, existing: rowFixture({ enabled: false }) });
    await expect(
      built.service.upsertProvider({}, upsertDto({ enabled: true, clientSecret: undefined })),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expectNoProviderWrite(built);
  });

  it('lets an Owner turn sign-in on for a verified provider that is off', async () => {
    const { service, repo } = asActor(OWNER_SESSION, { existing: rowFixture({ enabled: false }) });
    await service.upsertProvider({}, upsertDto({ enabled: true, clientSecret: undefined }));
    expect(repo.updateIfUnchanged).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ providerId: PROVIDER_ID }),
      expect.objectContaining({ enabled: true }),
    );
  });

  it('refuses a domain verification by an Admin before the DNS lookup and before any read', async () => {
    const built = asActor(ADMIN_SESSION, { existing: unverified(), txtRecords: PROOF });
    await expect(built.service.verifyDomain()).rejects.toBeInstanceOf(ForbiddenException);
    expect(built.ctx.requirePermission).toHaveBeenLastCalledWith('organization', 'manage-identity-provider');
    expect(built.resolveTxt).not.toHaveBeenCalled();
    expect(built.repo.findByProviderId).not.toHaveBeenCalled();
    expectNoProviderWrite(built);
  });

  it('lets an Owner verify the domain', async () => {
    const { service, repo, resolveTxt } = asActor(OWNER_SESSION, { existing: unverified(), txtRecords: PROOF });
    await expect(service.verifyDomain()).resolves.toMatchObject({ status: 'verified' });
    expect(resolveTxt).toHaveBeenCalledTimes(1);
    expect(repo.markDomainVerified).toHaveBeenCalledTimes(1);
  });

  it('lets a key verify the domain and turn sign-in on when its role and its scope hold both keys', async () => {
    const actor = keyPermissions({ organization: ['configure-sso', 'manage-identity-provider'] }, BOTH_KEYS_ROLE);

    const verifying = asActor(actor, { apiKeyAuth: true, existing: unverified(), txtRecords: PROOF });
    await expect(verifying.service.verifyDomain()).resolves.toMatchObject({ status: 'verified' });
    expect(verifying.repo.markDomainVerified).toHaveBeenCalledTimes(1);

    const enabling = asActor(actor, { apiKeyAuth: true, existing: rowFixture({ enabled: false }) });
    await enabling.service.upsertProvider({}, upsertDto({ enabled: true, clientSecret: undefined }));
    expect(enabling.repo.updateIfUnchanged).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ providerId: PROVIDER_ID }),
      expect.objectContaining({ enabled: true }),
    );
  });

  it('refuses an Admin who sends the stored client secret with no other change', async () => {
    const built = asActor(ADMIN_SESSION, { existing: rowFixture() });
    await expect(built.service.upsertProvider({}, upsertDto())).rejects.toBeInstanceOf(ForbiddenException);
    expect(built.ctx.requirePermission).toHaveBeenLastCalledWith('organization', 'manage-identity-provider');
    expectNoProviderWrite(built);
  });

  it('refuses a key scoped to configure-sso alone that sends the stored client secret and flips enabled', async () => {
    const actor = keyPermissions({ organization: ['configure-sso'] }, ADMIN_SESSION);
    const built = asActor(actor, { apiKeyAuth: true, existing: rowFixture() });
    await expect(built.service.upsertProvider({}, upsertDto({ enabled: false }))).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expectNoProviderWrite(built);
  });

  it('lets an Owner send the stored client secret unchanged, through the write that leaves the stored config alone', async () => {
    const { service, repo, discover, ctx } = asActor(OWNER_SESSION, { existing: rowFixture() });
    await service.upsertProvider({}, upsertDto());
    expect(ctx.requirePermission).toHaveBeenLastCalledWith('organization', 'manage-identity-provider');
    expect(repo.updateIfUnchanged).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ providerId: PROVIDER_ID }), {
      organizationId: ORG_ID,
      enabled: true,
      required: false,
      exactDomain: false,
      defaultRoleId: null,
      strict: false,
      breakGlassUserId: null,
      demoteOnMissingClaim: false,
      rolesClaimName: null,
    });
    expect(repo.updateAndUnlinkAccountsIfUnchanged).not.toHaveBeenCalled();
    expect(discover).not.toHaveBeenCalled();
  });

  it('lets an Admin add, list and delete role mappings without the identity provider permission', async () => {
    const { service, roleMappings, ctx } = asActor(ADMIN_SESSION, {
      existing: rowFixture(),
      mappings: mappingTo('role-reader'),
      mappingRow: mappingTo('role-reader')[0],
    });
    await service.upsertRoleMapping({ externalValue: 'Readers', internalRoleId: 'role-reader' });
    await expect(service.listRoleMappings()).resolves.toMatchObject([{ id: 'm1', internalRoleId: 'role-reader' }]);
    await expect(service.deleteRoleMapping('m1')).resolves.toEqual({ success: true });
    expect(roleMappings.upsert).toHaveBeenCalledWith(PROVIDER_ID, 'Readers', 'role-reader', expect.anything());
    expect(roleMappings.delete).toHaveBeenCalledWith('m1', expect.anything());
    expect(ctx.requirePermission).not.toHaveBeenCalledWith('organization', 'manage-identity-provider');
  });

  it('lets an Owner create the provider', async () => {
    const { service, discover, registerSSOProvider, repo } = asActor(OWNER_SESSION);
    await service.upsertProvider({ cookie: 'session' }, upsertDto());
    expect(discover).toHaveBeenCalledTimes(1);
    expect(registerSSOProvider).toHaveBeenCalledTimes(1);
    expect(repo.scopeRegistered).toHaveBeenCalledTimes(1);
  });

  it.each(CONFIG_CHANGES)(
    'lets an Owner change the %s while a mapping grants the Owner role',
    async (_label, change) => {
      const { service, discover, repo } = asActor(OWNER_SESSION, {
        existing: rowFixture(),
        mappings: mappingTo('role-owner'),
      });
      await service.upsertProvider({}, upsertDto(change));
      expect(discover).toHaveBeenCalledTimes(1);
      expect(
        repo.updateIfUnchanged.mock.calls.length + repo.updateAndUnlinkAccountsIfUnchanged.mock.calls.length,
      ).toBe(1);
    },
  );

  it('lets an Owner delete the provider', async () => {
    const { service, repo } = asActor(OWNER_SESSION, { existing: rowFixture() });
    await expect(service.deleteProvider()).resolves.toEqual({ success: true });
    expect(repo.deleteWithLinkedAccountsIfUnchanged).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: PROVIDER_ID }),
    );
  });

  it.each([
    ['a scope of configure-sso alone', { organization: ['configure-sso'] }],
    ['a scope that names both keys', { organization: ['configure-sso', 'manage-identity-provider'] }],
  ])('refuses a create and a re-point by a key of an Admin with %s', async (_label, scope) => {
    const actor = keyPermissions(scope, ADMIN_SESSION);
    expect(actor).toEqual(['organization:configure-sso']);

    const created = asActor(actor, { apiKeyAuth: true });
    await expect(created.service.upsertProvider({}, upsertDto())).rejects.toBeInstanceOf(ForbiddenException);
    expectNoProviderWrite(created);

    const repointed = asActor(actor, { apiKeyAuth: true, existing: rowFixture() });
    await expect(repointed.service.upsertProvider({}, upsertDto(OTHER_ISSUER))).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expectNoProviderWrite(repointed);
  });

  it('lets a key create and re-point the provider when its role and its scope hold both keys', async () => {
    const actor = keyPermissions({ organization: ['configure-sso', 'manage-identity-provider'] }, BOTH_KEYS_ROLE);
    expect([...actor].sort()).toEqual(['organization:configure-sso', IDENTITY_PROVIDER_KEY]);

    const created = asActor(actor, { apiKeyAuth: true });
    await created.service.upsertProvider({}, upsertDto());
    expect(created.repo.create).toHaveBeenCalledTimes(1);

    const repointed = asActor(actor, { apiKeyAuth: true, existing: rowFixture() });
    await repointed.service.upsertProvider({}, upsertDto({ issuer: 'https://new-idp.example.com' }));
    expect(repointed.repo.updateAndUnlinkAccountsIfUnchanged).toHaveBeenCalledTimes(1);
  });

  it('still asks for an owner when a holder of both keys re-points a provider that maps to the Owner role', async () => {
    const built = asActor(BOTH_KEYS_ROLE, { existing: rowFixture(), mappings: mappingTo('role-owner') });
    await expect(built.service.upsertProvider({}, upsertDto(OTHER_ISSUER))).rejects.toThrow(
      'Only an owner can change the identity provider',
    );
    expectNoProviderWrite(built);
  });

  it('refuses an Admin who re-points a strict provider with the permission refusal, before the strict owner rule', async () => {
    const built = asActor(ADMIN_SESSION, { existing: strictProvider() });
    const rejection = expect(built.service.upsertProvider({}, upsertDto(OTHER_ISSUER))).rejects;
    await rejection.toThrow('missing permission');
    expect(built.ctx.requirePermission).toHaveBeenLastCalledWith('organization', 'manage-identity-provider');
    expectNoProviderWrite(built);
  });

  it('gives the strict owner refusal to a holder of both keys who is not an owner and re-points a strict provider', async () => {
    const built = asActor(BOTH_KEYS_ROLE, { existing: strictProvider() });
    await expect(built.service.upsertProvider({}, upsertDto(OTHER_ISSUER))).rejects.toThrow(
      'Only an owner can change the identity provider, client credentials, domain, domain match mode, or roles claim of a strict provider',
    );
    expectNoProviderWrite(built);
  });

  it.each([
    ['a create', undefined, (service: OrganizationSsoService) => service.upsertProvider({}, upsertDto())],
    [
      'a re-point',
      rowFixture(),
      (service: OrganizationSsoService) => service.upsertProvider({}, upsertDto(OTHER_ISSUER)),
    ],
    ['a delete', rowFixture(), (service: OrganizationSsoService) => service.deleteProvider()],
    ['a domain verification', unverified(), (service: OrganizationSsoService) => service.verifyDomain()],
  ])('refuses %s at the entry for a caller with the key and no configure-sso', async (_label, existing, call) => {
    const built = asActor([IDENTITY_PROVIDER_KEY], { existing });
    await expect(call(built.service)).rejects.toBeInstanceOf(ForbiddenException);
    expect(built.ctx.requirePermission).toHaveBeenCalledTimes(1);
    expect(built.ctx.requirePermission).toHaveBeenCalledWith('organization', 'configure-sso');
    expect(built.repo.findByProviderId).not.toHaveBeenCalled();
    expectNoProviderWrite(built);
  });
});

describe('upsertProvider with role mappings in the environment and no issuer', () => {
  const HUB_ROLE_KEYS = { 'hydraos.admin': 'admin', 'hydraos.operator': 'operator', 'hydraos.reader': 'reader' };
  const seedEnv = (overrides: Record<string, string> = {}) => ({
    HYDRAOS_OPERATOR_ORG_ID: ORG_ID,
    HYDRAOS_BOOTSTRAP_SSO_ROLE_MAPPINGS: JSON.stringify(HUB_ROLE_KEYS),
    ...overrides,
  });
  const hubRoles = ['admin', 'operator', 'reader'].map((slug) => ({
    id: `role-${slug}`,
    slug,
    organizationId: null,
    isOwnerCapable: false,
  }));
  it('writes the mappings of the real catalog for the new operator provider and skips the owner role', async () => {
    const { service, repo, roleMappings, logger } = build({
      apiKeyAuth: true,
      rbacService: realCatalog(),
      seededRoleMappings: operatorSsoMappingsFromEnv(
        seedEnv({
          HYDRAOS_BOOTSTRAP_SSO_ROLE_MAPPINGS: JSON.stringify({ ...HUB_ROLE_KEYS, 'hydraos.owner': 'owner' }),
        }),
      ),
    });

    await service.upsertProvider({}, upsertDto());

    expect(roleMappings.upsert).toHaveBeenCalledTimes(3);
    expect(roleMappings.upsert).toHaveBeenCalledWith(PROVIDER_ID, 'hydraos.admin', 'role-admin', expect.anything());
    expect(roleMappings.upsert).toHaveBeenCalledWith(
      PROVIDER_ID,
      'hydraos.operator',
      'role-operator',
      expect.anything(),
    );
    expect(roleMappings.upsert).toHaveBeenCalledWith(PROVIDER_ID, 'hydraos.reader', 'role-reader', expect.anything());
    expect(repo.create.mock.invocationCallOrder[0]).toBeLessThan(roleMappings.upsert.mock.invocationCallOrder[0]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('owner-capable'));
    expect(logger.log).toHaveBeenCalledWith(
      `Operator SSO role mappings of provider ${PROVIDER_ID} org=${ORG_ID}` +
        ' mappingsWritten=[hydraos.admin,hydraos.operator,hydraos.reader] mappingsSkipped=[hydraos.owner]' +
        ' mappingRoles=[hydraos.admin=role-admin(system),hydraos.operator=role-operator(system),hydraos.reader=role-reader(system)]',
    );
    expect(logger.log).toHaveBeenCalledWith(
      expect.stringMatching(
        /^SSO provider org-org-1 created .* seededRoleMappings=\[hydraos\.admin,hydraos\.operator,hydraos\.reader\] \| actor=a@example\.com/,
      ),
    );
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('writes the mappings for a key whose role and scope hold configure-sso and manage-identity-provider', async () => {
    const { service, repo, roleMappings } = build({
      apiKeyAuth: true,
      actorPermissions: keyPermissions({ organization: ['configure-sso', 'manage-identity-provider'] }, BOTH_KEYS_ROLE),
      rbacService: realCatalog(),
      seededRoleMappings: operatorSsoMappingsFromEnv(seedEnv()),
    });

    await service.upsertProvider({}, upsertDto());

    expect(repo.create).toHaveBeenCalledTimes(1);
    expect(roleMappings.upsert).toHaveBeenCalledTimes(3);
    expect(repo.create.mock.invocationCallOrder[0]).toBeLessThan(roleMappings.upsert.mock.invocationCallOrder[0]);
  });

  it('writes no mapping when the key that creates the operator provider lacks manage-identity-provider', async () => {
    const { service, repo, roleMappings } = build({
      apiKeyAuth: true,
      actorPermissions: ['organization:configure-sso'],
      rbacService: realCatalog(),
      seededRoleMappings: operatorSsoMappingsFromEnv(seedEnv()),
    });

    await expect(service.upsertProvider({}, upsertDto())).rejects.toBeInstanceOf(ForbiddenException);

    expect(repo.create).not.toHaveBeenCalled();
    expect(roleMappings.upsert).not.toHaveBeenCalled();
  });

  it('writes the mappings when a person creates the operator provider in a session', async () => {
    const { service, registerSSOProvider, roleMappings } = build({
      organizationRoles: hubRoles,
      seededRoleMappings: operatorSsoMappingsFromEnv(seedEnv()),
    });

    await service.upsertProvider({ cookie: 'session' }, upsertDto());

    expect(registerSSOProvider).toHaveBeenCalledTimes(1);
    expect(roleMappings.upsert).toHaveBeenCalledTimes(3);
  });

  it('writes nothing for an organization that is not the operator organization', async () => {
    const { service, repo, roleMappings, rbac, logger } = build({
      apiKeyAuth: true,
      organizationRoles: hubRoles,
      seededRoleMappings: operatorSsoMappingsFromEnv(seedEnv({ HYDRAOS_OPERATOR_ORG_ID: 'org-operator' })),
    });

    await service.upsertProvider({}, upsertDto());

    expect(repo.create).toHaveBeenCalledTimes(1);
    expect(roleMappings.upsert).not.toHaveBeenCalled();
    expect(rbac.listOrganizationRoles).not.toHaveBeenCalled();
    expect(logger.log).not.toHaveBeenCalledWith(expect.stringContaining('seededRoleMappings'));
  });

  it('writes nothing when the environment has an issuer', async () => {
    const { service, repo, roleMappings } = build({
      apiKeyAuth: true,
      organizationRoles: hubRoles,
      seededRoleMappings: operatorSsoMappingsFromEnv(
        seedEnv({
          HYDRAOS_BOOTSTRAP_SSO_ISSUER: 'https://idp.example.com',
          HYDRAOS_BOOTSTRAP_SSO_CLIENT_ID: 'client-1',
          HYDRAOS_BOOTSTRAP_SSO_CLIENT_SECRET: 'secret-1',
          HYDRAOS_BOOTSTRAP_SSO_DOMAIN: 'example.com',
        }),
      ),
    });

    await service.upsertProvider({}, upsertDto());

    expect(repo.create).toHaveBeenCalledTimes(1);
    expect(roleMappings.upsert).not.toHaveBeenCalled();
  });

  it('writes nothing when the environment has no role mappings', async () => {
    const { service, repo, roleMappings } = build({
      apiKeyAuth: true,
      organizationRoles: hubRoles,
      seededRoleMappings: operatorSsoMappingsFromEnv({ HYDRAOS_OPERATOR_ORG_ID: ORG_ID }),
    });

    await service.upsertProvider({}, upsertDto());

    expect(repo.create).toHaveBeenCalledTimes(1);
    expect(roleMappings.upsert).not.toHaveBeenCalled();
  });

  it('writes nothing on an update of the operator provider', async () => {
    const { service, repo, roleMappings, rbac } = build({
      apiKeyAuth: true,
      existing: rowFixture(),
      organizationRoles: hubRoles,
      seededRoleMappings: operatorSsoMappingsFromEnv(seedEnv()),
    });

    await service.upsertProvider({}, upsertDto({ enabled: true }));

    expect(repo.updateIfUnchanged).toHaveBeenCalled();
    expect(roleMappings.upsert).not.toHaveBeenCalled();
    expect(rbac.listOrganizationRoles).not.toHaveBeenCalled();
  });

  it('writes the mappings after the session create and its organization update', async () => {
    const { service, repo, registerSSOProvider, roleMappings, rbac } = build({
      organizationRoles: hubRoles,
      seededRoleMappings: operatorSsoMappingsFromEnv(seedEnv()),
    });

    await service.upsertProvider({ cookie: 'session' }, upsertDto());

    const registered = registerSSOProvider.mock.invocationCallOrder[0];
    const scoped = repo.scopeRegistered.mock.invocationCallOrder[0];
    expect(registered).toBeLessThan(scoped);
    expect(scoped).toBeLessThan(rbac.listOrganizationRoles.mock.invocationCallOrder[0]);
    expect(scoped).toBeLessThan(roleMappings.upsert.mock.invocationCallOrder[0]);
  });

  it('records an empty list of seeded mappings when each entry is skipped', async () => {
    const { service, roleMappings, logger } = build({
      apiKeyAuth: true,
      organizationRoles: [],
      seededRoleMappings: operatorSsoMappingsFromEnv(seedEnv()),
    });

    await service.upsertProvider({}, upsertDto());

    expect(roleMappings.upsert).not.toHaveBeenCalled();
    expect(logger.log).toHaveBeenCalledWith(expect.stringContaining(' seededRoleMappings=[] | actor=a@example.com'));
  });

  it.each([
    { path: 'an API key', apiKeyAuth: true },
    { path: 'a session', apiKeyAuth: false },
  ])('reads no role and writes no mapping when the create with $path fails', async ({ apiKeyAuth }) => {
    const { service, repo, roleMappings, rbac } = build({
      apiKeyAuth,
      registerError: new Error('database is down'),
      organizationRoles: hubRoles,
      seededRoleMappings: operatorSsoMappingsFromEnv(seedEnv()),
    });
    repo.create.mockRejectedValue(new Error('database is down'));

    await expect(service.upsertProvider({}, upsertDto())).rejects.toThrow('database is down');

    expect(rbac.listOrganizationRoles).not.toHaveBeenCalled();
    expect(roleMappings.findAllForProvider).not.toHaveBeenCalled();
    expect(roleMappings.upsert).not.toHaveBeenCalled();
    expect(repo.delete).not.toHaveBeenCalled();
  });

  it.each([
    { path: 'an API key', apiKeyAuth: true },
    { path: 'a session', apiKeyAuth: false },
  ])('removes the provider that $path created and rejects when a mapping write fails', async ({ apiKeyAuth }) => {
    const { service, repo, registerSSOProvider, roleMappings, logger } = build({
      apiKeyAuth,
      organizationRoles: hubRoles,
      seededRoleMappings: operatorSsoMappingsFromEnv(seedEnv()),
    });
    roleMappings.upsert.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Foreign key constraint failed on SsoRoleMapping', {
        code: 'P2003',
        clientVersion: 'test',
      }),
    );

    const failure = await service.upsertProvider({}, upsertDto()).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(InternalServerErrorException);
    expect(failure).toMatchObject({
      message:
        'The SSO provider was not created: the role mappings of the hub environment were not written' +
        ' (PrismaClientKnownRequestError). Create the provider again.',
    });
    expect(apiKeyAuth ? repo.create : registerSSOProvider).toHaveBeenCalledTimes(1);
    expect(repo.delete).toHaveBeenCalledTimes(1);
    expect(repo.delete).toHaveBeenCalledWith(PROVIDER_ID);
    expect(roleMappings.upsert.mock.invocationCallOrder[0]).toBeLessThan(repo.delete.mock.invocationCallOrder[0]);
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      `Operator SSO role mappings not all written for the new provider ${PROVIDER_ID}; the hub removes the provider and its mappings: Foreign key constraint failed on SsoRoleMapping`,
      expect.stringContaining('PrismaClientKnownRequestError'),
    );
    expect(logger.log).not.toHaveBeenCalledWith(expect.stringContaining('created'));
  });

  it('names the mappings that it wrote and removes them with the provider when a later write fails', async () => {
    const { service, repo, roleMappings, logger } = build({
      apiKeyAuth: true,
      organizationRoles: hubRoles,
      seededRoleMappings: operatorSsoMappingsFromEnv(seedEnv()),
    });
    roleMappings.upsert.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('connection lost'));

    await expect(service.upsertProvider({}, upsertDto())).rejects.toBeInstanceOf(InternalServerErrorException);

    expect(logger.warn).toHaveBeenCalledWith(
      `Operator SSO role mappings of provider ${PROVIDER_ID} not all written:` +
        ' mappingsWritten=[hydraos.admin] mappingsSkipped=[] mappingRoles=[hydraos.admin=role-admin(system)]',
    );
    expect(repo.delete).toHaveBeenCalledWith(PROVIDER_ID);
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it('says that the provider exists with incomplete mappings when its removal fails, and still rejects', async () => {
    const { service, repo, roleMappings, logger } = build({
      apiKeyAuth: true,
      organizationRoles: hubRoles,
      seededRoleMappings: operatorSsoMappingsFromEnv(seedEnv()),
    });
    const writeFailure = new Error('connection lost');
    roleMappings.upsert.mockRejectedValue(writeFailure);
    repo.delete.mockRejectedValue(new Error('delete refused'));

    const failure = await service.upsertProvider({}, upsertDto()).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(InternalServerErrorException);
    expect(failure).toHaveProperty('cause', writeFailure);
    expect(failure).toMatchObject({
      message:
        'The SSO provider exists, but the role mappings of the hub environment were not written (Error).' +
        ' The next hub start writes them.',
    });
    expect(failure).not.toMatchObject({ message: expect.stringContaining('Create the provider again') });
    expect(logger.error).toHaveBeenCalledTimes(2);
    expect(logger.error).toHaveBeenLastCalledWith(
      `SSO provider ${PROVIDER_ID} was not removed after the role mapping failure: it exists and its role mappings are not complete. The next hub start writes them: delete refused`,
    );
  });
});

describe('upsertProvider strict options', () => {
  const OWNER_ROLES = { 'role-owner': { isOwnerCapable: true }, 'role-plain': {}, 'role-basic': {} };
  const USABLE_CANDIDATE: BreakGlassCandidate = {
    assignedRoleId: 'role-owner',
    banned: false,
    banExpires: null,
    hasPassword: true,
  };
  const REQUIRED_MESSAGE = 'Require SSO must be on to turn on strict mode';
  const BREAK_GLASS_MISSING_MESSAGE = 'Strict mode needs a break-glass account';
  const BREAK_GLASS_UNUSABLE_MESSAGE = 'The break-glass account must be an owner of this organization who has a password';
  const DEMOTION_MESSAGE = 'Demotion needs a roles claim name and a default role';
  const OWNER_MESSAGE = 'Only an owner can change strict mode or the break-glass account';

  const stored = (overrides: Record<string, unknown> = {}) => rowFixture({ required: true, ...overrides });
  const strictStored = (overrides: Record<string, unknown> = {}) =>
    stored({ strict: true, breakGlassUserId: 'user-9', ...overrides });
  const configThatForwards = (claimName: string) =>
    JSON.stringify({
      issuer: 'https://idp.example.com',
      clientId: 'client-1',
      clientSecret: 'secret-1',
      mapping: { extraFields: { [claimName]: claimName } },
    });

  function buildStrict(opts: Parameters<typeof build>[0] = {}) {
    return build({ existing: stored(), actorOwnerCapable: true, rolesById: OWNER_ROLES, ...opts });
  }

  const writtenState = (repo: ReturnType<typeof build>['repo']) => repo.updateIfUnchanged.mock.calls[0]?.[1];
  const expectNoWrite = (repo: ReturnType<typeof build>['repo']) => {
    expect(repo.updateIfUnchanged).not.toHaveBeenCalled();
    expect(repo.updateAndUnlinkAccountsIfUnchanged).not.toHaveBeenCalled();
  };

  it('keeps the stored values when the body has none of the three fields', async () => {
    const { service, repo } = buildStrict({
      existing: strictStored({
        demoteOnMissingClaim: true,
        rolesClaimName: 'roles',
        defaultRoleId: 'role-basic',
        oidcConfig: configThatForwards('roles'),
      }),
      actorOwnerCapable: false,
    });

    await service.upsertProvider({}, upsertDto({ clientSecret: undefined }));

    expect(writtenState(repo)).toMatchObject({
      strict: true,
      breakGlassUserId: 'user-9',
      demoteOnMissingClaim: true,
    });
    expect(repo.findBreakGlassCandidate).not.toHaveBeenCalled();
  });

  it('turns strict mode on with a usable break-glass account', async () => {
    const { service, repo } = buildStrict({ breakGlassCandidate: USABLE_CANDIDATE });

    await service.upsertProvider({}, upsertDto({ strict: true, breakGlassUserId: 'user-9' }));

    expect(repo.findBreakGlassCandidate).toHaveBeenCalledExactlyOnceWith(ORG_ID, 'user-9');
    expect(writtenState(repo)).toMatchObject({ strict: true, breakGlassUserId: 'user-9', required: true });
  });

  it('refuses strict mode without required', async () => {
    const { service, repo } = buildStrict({ breakGlassCandidate: USABLE_CANDIDATE });

    await expect(
      service.upsertProvider({}, upsertDto({ strict: true, required: false, breakGlassUserId: 'user-9' })),
    ).rejects.toThrow(new BadRequestException(REQUIRED_MESSAGE));
    expectNoWrite(repo);
  });

  it('refuses strict mode with no break-glass account', async () => {
    const { service, repo } = buildStrict();

    await expect(service.upsertProvider({}, upsertDto({ strict: true }))).rejects.toThrow(
      new BadRequestException(BREAK_GLASS_MISSING_MESSAGE),
    );
    expectNoWrite(repo);
  });

  it('refuses strict mode on a domain that is not verified', async () => {
    const { service, repo } = buildStrict({
      existing: stored({ domainVerifiedAt: null, required: false, enabled: false }),
      breakGlassCandidate: USABLE_CANDIDATE,
    });

    await expect(
      service.upsertProvider({}, upsertDto({ strict: true, breakGlassUserId: 'user-9' })),
    ).rejects.toThrow(new BadRequestException('Verify the domain before enabling or requiring SSO'));
    expectNoWrite(repo);
  });

  it.each([
    ['no member row', null],
    ['a role that is not owner-capable', { ...USABLE_CANDIDATE, assignedRoleId: 'role-plain' }],
    ['a role that is gone', { ...USABLE_CANDIDATE, assignedRoleId: 'role-missing' }],
    ['an active ban', { ...USABLE_CANDIDATE, banned: true }],
    ['no password account', { ...USABLE_CANDIDATE, hasPassword: false }],
  ])('refuses a break-glass account with %s', async (_label, breakGlassCandidate) => {
    const { service, repo } = buildStrict({ breakGlassCandidate });

    await expect(
      service.upsertProvider({}, upsertDto({ strict: true, breakGlassUserId: 'user-9' })),
    ).rejects.toThrow(new BadRequestException(BREAK_GLASS_UNUSABLE_MESSAGE));
    expectNoWrite(repo);
  });

  it('checks the stored break-glass account again when strict mode turns on', async () => {
    const { service, repo } = buildStrict({
      existing: stored({ breakGlassUserId: 'user-9' }),
      breakGlassCandidate: { ...USABLE_CANDIDATE, hasPassword: false },
    });

    await expect(service.upsertProvider({}, upsertDto({ strict: true }))).rejects.toThrow(
      new BadRequestException(BREAK_GLASS_UNUSABLE_MESSAGE),
    );
    expectNoWrite(repo);
  });

  it('refuses to turn strict mode off for a caller who is not owner-capable', async () => {
    const { service, repo } = buildStrict({ existing: strictStored(), actorOwnerCapable: false });

    await expect(service.upsertProvider({}, upsertDto({ clientSecret: undefined, strict: false }))).rejects.toThrow(
      new ForbiddenException(OWNER_MESSAGE),
    );
    expectNoWrite(repo);
  });

  it('refuses to turn strict mode on for a caller who is not owner-capable', async () => {
    const { service, repo } = buildStrict({ actorOwnerCapable: false, breakGlassCandidate: USABLE_CANDIDATE });

    await expect(
      service.upsertProvider({}, upsertDto({ clientSecret: undefined, strict: true, breakGlassUserId: 'user-9' })),
    ).rejects.toThrow(new ForbiddenException(OWNER_MESSAGE));
    expectNoWrite(repo);
  });

  it('refuses another break-glass account from a caller who is not owner-capable', async () => {
    const { service, repo } = buildStrict({
      existing: strictStored(),
      actorOwnerCapable: false,
      breakGlassCandidate: USABLE_CANDIDATE,
    });

    await expect(
      service.upsertProvider({}, upsertDto({ clientSecret: undefined, breakGlassUserId: 'user-7' })),
    ).rejects.toThrow(new ForbiddenException(OWNER_MESSAGE));
    expectNoWrite(repo);
  });

  it('refuses to clear the break-glass account while strict mode stays on', async () => {
    const { service, repo } = buildStrict({ existing: strictStored() });

    await expect(service.upsertProvider({}, upsertDto({ breakGlassUserId: null }))).rejects.toThrow(
      new BadRequestException(BREAK_GLASS_MISSING_MESSAGE),
    );
    expectNoWrite(repo);
  });

  it('refuses an identity provider change of a strict provider from a caller who is not owner-capable', async () => {
    const { service, repo } = buildStrict({ existing: strictStored(), actorOwnerCapable: false });

    await expect(
      service.upsertProvider({}, upsertDto({ issuer: 'https://other-idp.example.com' })),
    ).rejects.toThrow(
      new ForbiddenException(
        'Only an owner can change the identity provider, client credentials, domain, domain match mode, or roles claim of a strict provider',
      ),
    );
    expectNoWrite(repo);
  });

  it.each([
    ['client id', { clientId: 'client-2' }],
    ['client secret', { clientSecret: 'secret-2' }],
    ['roles claim', { rolesClaimName: 'groups' }],
    ['domain', { domain: 'other.example.com' }],
    ['domain match mode', { exactDomain: true }],
  ])('refuses a %s change of a strict provider from a caller who is not owner-capable', async (_label, change) => {
    const { service, repo } = buildStrict({ existing: strictStored(), actorOwnerCapable: false });

    await expect(
      service.upsertProvider({}, upsertDto({ clientSecret: undefined, ...change })),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expectNoWrite(repo);
  });

  it('lets an owner-capable caller change the identity provider of a strict provider', async () => {
    const { service, repo } = buildStrict({ existing: strictStored() });

    await service.upsertProvider({}, upsertDto({ issuer: 'https://other-idp.example.com' }));

    expect(repo.updateAndUnlinkAccountsIfUnchanged.mock.calls[0]?.[1]).toMatchObject({
      issuer: 'https://other-idp.example.com',
      strict: true,
      breakGlassUserId: 'user-9',
    });
  });

  it('turns strict mode off when the domain changes', async () => {
    const { service, repo } = buildStrict({ existing: strictStored() });

    await service.upsertProvider({}, upsertDto({ domain: 'other.example.com' }));

    expect(repo.updateAndUnlinkAccountsIfUnchanged.mock.calls[0]?.[1]).toMatchObject({
      strict: false,
      required: false,
      enabled: false,
      breakGlassUserId: 'user-9',
    });
  });

  it('refuses the removal of a strict provider from a caller who is not owner-capable', async () => {
    const { service, repo } = buildStrict({ existing: strictStored(), actorOwnerCapable: false });

    await expect(service.deleteProvider()).rejects.toThrow(
      new ForbiddenException('Only an owner can remove a strict SSO provider'),
    );
    expect(repo.deleteWithLinkedAccountsIfUnchanged).not.toHaveBeenCalled();
  });

  it('lets an owner-capable caller remove a strict provider', async () => {
    const { service, repo } = buildStrict({ existing: strictStored() });

    await expect(service.deleteProvider()).resolves.toEqual({ success: true });
    expect(repo.deleteWithLinkedAccountsIfUnchanged).toHaveBeenCalledWith(strictStored());
  });

  it.each([
    ['no roles claim name', { rolesClaimName: null, defaultRoleId: 'role-basic' }],
    ['no default role', { rolesClaimName: 'roles', defaultRoleId: null }],
  ])('refuses demotion with %s', async (_label, existing) => {
    const { service, repo } = buildStrict({ existing: stored(existing) });

    await expect(service.upsertProvider({}, upsertDto({ demoteOnMissingClaim: true }))).rejects.toThrow(
      new BadRequestException(DEMOTION_MESSAGE),
    );
    expectNoWrite(repo);
  });

  it('turns demotion on with a roles claim name and a default role', async () => {
    const { service, repo } = buildStrict({
      existing: stored({ rolesClaimName: 'roles', defaultRoleId: 'role-basic' }),
      actorOwnerCapable: false,
    });

    await service.upsertProvider({}, upsertDto({ clientSecret: undefined, demoteOnMissingClaim: true }));

    expect(writtenState(repo)).toMatchObject({ demoteOnMissingClaim: true });
  });

  it('writes a config that forwards the roles claim when demotion turns on over a stored config that does not', async () => {
    const { service, repo, discover } = buildStrict({
      existing: stored({ rolesClaimName: 'roles', defaultRoleId: 'role-basic' }),
    });

    await service.upsertProvider({}, upsertDto({ clientSecret: undefined, demoteOnMissingClaim: true }));

    expect(discover).toHaveBeenCalledExactlyOnceWith('https://idp.example.com');
    expect(repo.updateAndUnlinkAccountsIfUnchanged).not.toHaveBeenCalled();
    expect(writtenState(repo)).toMatchObject({ demoteOnMissingClaim: true, rolesClaimName: 'roles' });
    expect(storedConfigForwardsClaim(writtenState(repo)?.oidcConfig ?? null, 'roles')).toBe(true);
  });

  it('writes no config when demotion turns on over a stored config that forwards the roles claim', async () => {
    const { service, repo, discover } = buildStrict({
      existing: stored({
        rolesClaimName: 'roles',
        defaultRoleId: 'role-basic',
        oidcConfig: configThatForwards('roles'),
      }),
    });

    await service.upsertProvider({}, upsertDto({ clientSecret: undefined, demoteOnMissingClaim: true }));

    expect(discover).not.toHaveBeenCalled();
    expect(writtenState(repo)).toMatchObject({ demoteOnMissingClaim: true });
    expect(writtenState(repo)).not.toHaveProperty('oidcConfig');
  });

  it('writes no config and asks for no identity provider permission when demotion stays off over a stored config that does not forward the roles claim', async () => {
    const { service, repo, discover, ctx } = buildStrict({
      existing: strictStored({ rolesClaimName: 'roles', defaultRoleId: 'role-basic' }),
      actorOwnerCapable: false,
      actorPermissions: ['organization:configure-sso'],
    });

    await service.upsertProvider({}, upsertDto({ clientSecret: undefined }));

    expect(discover).not.toHaveBeenCalled();
    expect(ctx.requirePermission).not.toHaveBeenCalledWith('organization', 'manage-identity-provider');
    expect(repo.updateAndUnlinkAccountsIfUnchanged).not.toHaveBeenCalled();
    expect(writtenState(repo)).toMatchObject({ demoteOnMissingClaim: false, rolesClaimName: 'roles' });
    expect(writtenState(repo)).not.toHaveProperty('oidcConfig');
  });

  it('refuses a save that keeps demotion on over a stored config that does not forward the roles claim without the identity provider permission', async () => {
    const { service, repo } = buildStrict({
      existing: stored({ demoteOnMissingClaim: true, rolesClaimName: 'roles', defaultRoleId: 'role-basic' }),
      actorOwnerCapable: false,
      actorPermissions: ['organization:configure-sso'],
    });

    await expect(service.upsertProvider({}, upsertDto({ clientSecret: undefined }))).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expectNoWrite(repo);
  });

  it('refuses a change of demoteOnMissingClaim from a caller who cannot assign the default role', async () => {
    const { service, repo } = buildStrict({
      existing: stored({ rolesClaimName: 'roles', defaultRoleId: 'role-basic' }),
      actorOwnerCapable: false,
      assignable: false,
    });

    await expect(
      service.upsertProvider({}, upsertDto({ clientSecret: undefined, demoteOnMissingClaim: true })),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expectNoWrite(repo);
  });

  it('does not check an unchanged break-glass account again', async () => {
    const { service, repo } = buildStrict({ existing: strictStored(), actorOwnerCapable: false });

    await service.upsertProvider({}, upsertDto({ clientSecret: undefined, enabled: true }));

    expect(repo.findBreakGlassCandidate).not.toHaveBeenCalled();
    expect(writtenState(repo)).toMatchObject({ strict: true, breakGlassUserId: 'user-9' });
  });

  it('returns the three values, and the audit line holds them', async () => {
    const { service, logger } = buildStrict({
      existing: stored({ rolesClaimName: 'roles', defaultRoleId: 'role-basic' }),
      breakGlassCandidate: USABLE_CANDIDATE,
    });

    const response = await service.upsertProvider(
      {},
      upsertDto({ strict: true, breakGlassUserId: 'user-9', demoteOnMissingClaim: true }),
    );

    expect(response).toMatchObject({ strict: true, breakGlassUserId: 'user-9', demoteOnMissingClaim: true });
    expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('strict=true breakGlass=user-9 demote=true'));
  });

  it('returns the three stored values from the read route', async () => {
    const { service } = buildStrict({ existing: strictStored() });

    await expect(service.getProvider()).resolves.toMatchObject({
      strict: true,
      breakGlassUserId: 'user-9',
      demoteOnMissingClaim: false,
    });
  });

  describe('the break-glass account against the owner rule of a caller', () => {
    const catalog = [
      { resource: 'organization', action: 'configure-sso', description: '', audit: 'mutating' as const },
      { resource: 'device', action: 'read', description: '', audit: 'read-only' as const },
      { resource: 'device', action: 'write', description: '', audit: 'mutating' as const },
    ];
    const EACH_TENANT_KEY = ['organization:configure-sso', 'device:read', 'device:write'];
    const KEY_OF_ANOTHER_CATALOG = 'staff:impersonate';
    const roleRow = (id: string, keys: string[], archivedAt: Date | null = null) => ({
      id,
      name: id,
      slug: id,
      isSystem: false,
      organizationId: ORG_ID,
      archivedAt,
      rolePermissions: keys.map((key) => {
        const [resource, action] = key.split(':');
        return { permission: { resource, action } };
      }),
      _count: { members: 1, invitations: 0 },
    });
    const roles = [
      roleRow('role-owner', EACH_TENANT_KEY),
      roleRow('role-plain', ['device:read']),
      roleRow('role-managed-owner', [...EACH_TENANT_KEY, KEY_OF_ANOTHER_CATALOG]),
      roleRow('role-managed-plain', ['device:read', KEY_OF_ANOTHER_CATALOG]),
      roleRow('role-archived-owner', EACH_TENANT_KEY, new Date('2026-01-01')),
    ];
    const prisma = {
      organizationMemberRole: {
        findUnique: vi.fn(({ where }: { where: { id: string } }) =>
          Promise.resolve(roles.find((role) => role.id === where.id) ?? null),
        ),
      },
      rolePermission: {
        findMany: vi.fn(({ where }: { where: { roleId: string } }) =>
          Promise.resolve(
            roles.filter((role) => role.id === where.roleId && role.archivedAt === null).flatMap((role) => role.rolePermissions),
          ),
        ),
      },
    };
    const config = { permissions: catalog, systemRoles: [] };
    const realRbac = () => new RbacService(prisma as never, config);
    const buildWithCandidate = (breakGlassCandidate: BreakGlassCandidate | null) =>
      build({
        existing: stored(),
        rbacService: realRbac(),
        realRbacResolver: new RbacResolverService(prisma as never, config),
        actorPermissions: new Set([...EACH_TENANT_KEY, 'organization:manage-identity-provider']),
        breakGlassCandidate,
      });
    const strictSave = () => upsertDto({ strict: true, breakGlassUserId: 'user-9' });

    it('accepts a member whose role holds each tenant permission and is outside the catalog', async () => {
      await expect(realRbac().getRoleById('role-managed-owner', ORG_ID)).rejects.toBeInstanceOf(NotFoundException);
      const { service, repo } = buildWithCandidate({ ...USABLE_CANDIDATE, assignedRoleId: 'role-managed-owner' });

      await service.upsertProvider({}, strictSave());

      expect(writtenState(repo)).toMatchObject({ strict: true, breakGlassUserId: 'user-9' });
    });

    it('accepts a member whose role is in the catalog and holds each tenant permission', async () => {
      const { service, repo } = buildWithCandidate({ ...USABLE_CANDIDATE, assignedRoleId: 'role-owner' });

      await service.upsertProvider({}, strictSave());

      expect(writtenState(repo)).toMatchObject({ strict: true, breakGlassUserId: 'user-9' });
    });

    it.each([
      ['no member row', null],
      ['a role outside the catalog that lacks a tenant permission', { ...USABLE_CANDIDATE, assignedRoleId: 'role-managed-plain' }],
      ['a role in the catalog that lacks a tenant permission', { ...USABLE_CANDIDATE, assignedRoleId: 'role-plain' }],
      ['an archived role', { ...USABLE_CANDIDATE, assignedRoleId: 'role-archived-owner' }],
      ['a role that does not exist', { ...USABLE_CANDIDATE, assignedRoleId: 'role-missing' }],
      ['an owner role outside the catalog and an active ban', { ...USABLE_CANDIDATE, assignedRoleId: 'role-managed-owner', banned: true }],
      ['an owner role outside the catalog and no password account', { ...USABLE_CANDIDATE, assignedRoleId: 'role-managed-owner', hasPassword: false }],
    ])('refuses a break-glass account with %s', async (_label, breakGlassCandidate) => {
      const { service, repo } = buildWithCandidate(breakGlassCandidate);

      await expect(service.upsertProvider({}, strictSave())).rejects.toThrow(
        new BadRequestException(BREAK_GLASS_UNUSABLE_MESSAGE),
      );
      expectNoWrite(repo);
    });
  });
});

const FIRST_REFUSAL = { limit: 30, windowSeconds: 3600, retryAfterSeconds: 1800, firstRefusal: true };

describe('refusal of the provider write budget', () => {
  const refuseOnFirstHit = (writeThrottle: ReturnType<typeof build>['writeThrottle']) =>
    writeThrottle.consume.mockImplementation(
      async (
        _organizationId: string,
        _userId: string,
        _purpose: string,
        onFirstRefusal: (counter: string, details: typeof FIRST_REFUSAL) => Promise<void>,
      ) => {
        await onFirstRefusal('user', FIRST_REFUSAL);
        throw new ThrottlerException(FIRST_REFUSAL);
      },
    );

  it.each([
    ['save', (service: OrganizationSsoService) => service.upsertProvider({}, upsertDto())],
    ['connection-test', (service: OrganizationSsoService) => service.testConnection()],
  ])('leaves one throttled event row on the first refusal of a %s', async (purpose, call) => {
    const { service, writeThrottle, eventLog } = build({ existing: rowFixture() });
    refuseOnFirstHit(writeThrottle);

    await expect(call(service)).rejects.toBeInstanceOf(ThrottlerException);

    expect(eventLog.recordBestEffort).toHaveBeenCalledTimes(1);
    expect(eventLog.recordBestEffort).toHaveBeenCalledWith(
      expect.objectContaining({
        resource: 'sso-provider',
        action: 'throttled',
        actionKey: 'sso-provider.throttled',
        outcome: 'FAILED',
        actorId: 'u1',
        targetId: PROVIDER_ID,
        targetLabel: null,
        metadata: { purpose, counter: 'user', limit: 30, windowSeconds: 3600 },
      }),
    );
  });

  it('writes no row for a later refusal of the same window', async () => {
    const { service, writeThrottle, eventLog } = build({ existing: rowFixture() });
    writeThrottle.consume.mockRejectedValue(new ThrottlerException({ ...FIRST_REFUSAL, firstRefusal: false }));

    await expect(service.upsertProvider({}, upsertDto())).rejects.toBeInstanceOf(ThrottlerException);
    await expect(service.testConnection()).rejects.toBeInstanceOf(ThrottlerException);

    expect(eventLog.recordBestEffort).not.toHaveBeenCalled();
  });
});

describe('upsertProvider request budget', () => {
  it('counts the save on the save request budget after the configure-sso check', async () => {
    const { service, writeThrottle, ctx, repo } = build({ existing: rowFixture() });

    await service.upsertProvider({}, upsertDto());

    expect(writeThrottle.consume).toHaveBeenCalledWith(ORG_ID, 'u1', 'save', expect.any(Function));
    expect(vi.mocked(ctx.requirePermission).mock.invocationCallOrder[0]).toBeLessThan(
      writeThrottle.consume.mock.invocationCallOrder[0] ?? Infinity,
    );
    expect(writeThrottle.consume.mock.invocationCallOrder[0]).toBeLessThan(
      repo.findByProviderId.mock.invocationCallOrder[0] ?? Infinity,
    );
  });

  it('counts nothing when the caller lacks configure-sso', async () => {
    const { service, writeThrottle, repo } = build({ permitted: false, existing: rowFixture() });

    await expect(service.upsertProvider({}, upsertDto())).rejects.toBeInstanceOf(ForbiddenException);

    expect(writeThrottle.consume).not.toHaveBeenCalled();
    expect(repo.findByProviderId).not.toHaveBeenCalled();
  });

  it('answers the refusal of the request budget before any lookup of the provider', async () => {
    const { service, writeThrottle, repo } = build({ existing: rowFixture() });
    writeThrottle.consume.mockRejectedValue(new ThrottlerException());

    await expect(service.upsertProvider({}, upsertDto())).rejects.toBeInstanceOf(ThrottlerException);

    expect(repo.findByProviderId).not.toHaveBeenCalled();
  });
});
