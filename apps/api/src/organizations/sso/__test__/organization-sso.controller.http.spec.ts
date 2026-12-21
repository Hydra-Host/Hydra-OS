// Proves: GET .../sso-provider answers a typed 404 JSON body when nothing is configured, never an empty 200.
// Setup: the real controller over HTTP with a stubbed service; the PUT cases run the real service and RbacService.
import { DiscoveryError } from '@better-auth/sso';
import { BadRequestException, INestApplication, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { RbacService } from '@repo/auth/rbac';
import type { Server } from 'http';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthType } from '../../../auth/identity-context';
import { DesignationOperatorPolicy } from '../../../common/authz/operator-policy';
import { ContextService, type RequestContext } from '../../../common/context/context.service';
import { MAIN_APP_PERMISSIONS, MAIN_APP_SYSTEM_ROLES } from '../../../permissions/permissions.constants';
import { OrganizationSsoController } from '../organization-sso.controller';
import { OrganizationSsoService } from '../organization-sso.service';
import { SsoDomainCheckThrottleGuard } from '../sso-domain-check.guard';
import { SsoProviderWriteThrottleGuard } from '../sso-provider-write.guard';
import { SsoVerifyDomainThrottleGuard } from '../sso-verify-domain.guard';

const PATH = '/api/v1/organizations/sso-provider';

describe('OrganizationSsoController GET provider (HTTP)', () => {
  let app: INestApplication;
  let server: Server;
  const getProvider = vi.fn();
  const verifyDomain = vi.fn();
  const testConnection = vi.fn();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [OrganizationSsoController],
      providers: [{ provide: OrganizationSsoService, useValue: { getProvider, verifyDomain, testConnection } }],
    })
      .overrideGuard(SsoDomainCheckThrottleGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(SsoVerifyDomainThrottleGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(SsoProviderWriteThrottleGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
    server = app.getHttpServer() as Server;
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    getProvider.mockReset();
    verifyDomain.mockReset();
    testConnection.mockReset();
  });

  it('answers 404 with a JSON message when no provider is configured', async () => {
    getProvider.mockRejectedValue(new NotFoundException('No SSO provider is configured for this organization'));

    const response = await request(server).get(PATH);

    expect(response.status).toBe(404);
    expect(response.headers['content-type']).toContain('application/json');
    expect(response.body).toMatchObject({ message: 'No SSO provider is configured for this organization' });
  });

  it('answers 200 with the provider as JSON when one exists', async () => {
    const provider = {
      providerId: 'org-1',
      issuer: 'https://idp.example.com',
      domain: 'example.com',
      exactDomain: false,
      clientId: 'client-1',
      enabled: true,
      required: false,
      defaultRoleId: null,
      domainVerification: { status: 'verified', recordName: 'n', recordValue: 'v', verifiedAt: new Date('2026-01-01') },
      createdAt: new Date('2026-01-01'),
      updatedAt: new Date('2026-01-02'),
    };
    getProvider.mockResolvedValue(provider);

    const response = await request(server).get(PATH);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      providerId: 'org-1',
      clientId: 'client-1',
      exactDomain: false,
      defaultRoleId: null,
    });
  });

  it('answers the verify-domain result as JSON', async () => {
    verifyDomain.mockResolvedValue({
      status: 'pending',
      recordName: '_hydraos-sso.example.com',
      recordValue: 'hydraos-sso-verification=abc',
      reason: 'No TXT record was found',
      verifiedAt: null,
    });

    const response = await request(server).post(`${PATH}/verify-domain`).send({});

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ status: 'pending', recordName: '_hydraos-sso.example.com' });
  });
});

describe('OrganizationSsoController POST test-connection (HTTP)', () => {
  let app: INestApplication;
  let server: Server;
  const getProvider = vi.fn();
  const testConnection = vi.fn();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [OrganizationSsoController],
      providers: [{ provide: OrganizationSsoService, useValue: { getProvider, testConnection } }],
    })
      .overrideGuard(SsoDomainCheckThrottleGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(SsoVerifyDomainThrottleGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(SsoProviderWriteThrottleGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
    server = app.getHttpServer() as Server;
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    testConnection.mockReset();
  });

  it('answers 404 with a JSON body when no provider is configured', async () => {
    testConnection.mockRejectedValue(new NotFoundException('No SSO provider is configured for this organization'));

    const response = await request(server).post(`${PATH}/test-connection`).send({});

    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ message: 'No SSO provider is configured for this organization' });
  });

  it('answers 200 with the discriminated status shape as JSON', async () => {
    testConnection.mockResolvedValue({
      discovery: { ok: true, error: null },
      roleMapping: {
        claimNameConfigured: true,
        mappingCount: 1,
        hasOwnerCapableMapping: false,
        status: 'configured-and-verified',
        lastVerifiedAt: new Date('2026-03-01'),
        lastResolvedRoleName: 'Admin',
      },
      overallStatus: 'ok',
    });

    const response = await request(server).post(`${PATH}/test-connection`).send({});

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      discovery: { ok: true, error: null },
      roleMapping: { status: 'configured-and-verified', lastResolvedRoleName: 'Admin' },
      overallStatus: 'ok',
    });
  });
});

describe('OrganizationSsoController PUT role-mappings (HTTP)', () => {
  let app: INestApplication;
  let server: Server;
  const upsert = vi.fn();
  const actorPermissions = new Set(['organization:configure-sso', 'member:read']);
  const roles = new Map(
    [
      { id: 'role-reader', keys: [['member', 'read']] },
      { id: 'role-billing', keys: [['member', 'read'], ['billing', 'manage']] },
    ].map(({ id, keys }) => [
      id,
      {
        id,
        name: id,
        archivedAt: null,
        organizationId: 'org-1',
        rolePermissions: keys.map(([resource, action]) => ({ permission: { resource, action } })),
      },
    ]),
  );

  beforeAll(async () => {
    vi.stubEnv('BETTER_AUTH_SECRET', 'test-better-auth-secret-at-least-32-chars-long');
    const organizationMemberRole = {
      findUnique: ({ where }: { where: { id: string } }) => Promise.resolve(roles.get(where.id) ?? null),
    };
    const lockTx = { $executeRaw: () => Promise.resolve(1), organizationMemberRole };
    const rbacService = new RbacService(
      {
        $transaction: (action: (tx: typeof lockTx) => Promise<unknown>) => action(lockTx),
        organizationMemberRole,
      } as never,
      {
        permissions: [
          { resource: 'organization', action: 'configure-sso', description: '', audit: 'mutating' },
          { resource: 'member', action: 'read', description: '', audit: 'read-only' },
          { resource: 'billing', action: 'manage', description: '', audit: 'mutating' },
        ],
        systemRoles: [],
      },
    );
    const ctx = {
      organizationId: 'org-1',
      permissions: actorPermissions,
      requirePermission: vi.fn(),
      buildAuditPayload: () => ({ triggeredBy: 'u1', triggeredByEmail: 'a@example.com', organizationId: 'org-1' }),
    } as unknown as ContextService;
    const service = new OrganizationSsoService(
      { findByProviderId: () => Promise.resolve({ providerId: 'org-1' }) } as never,
      ctx,
      {} as never,
      vi.fn(),
      { resolveTxt: vi.fn() },
      { log: vi.fn(), error: vi.fn(), warn: vi.fn() } as never,
      { upsert } as never,
      rbacService,
      null,
      { resolveEffectivePermissions: vi.fn() },
      { consume: vi.fn(), recordFailure: vi.fn() } as never,
      { recordBestEffort: vi.fn() } as never,
      { refusalFor: vi.fn().mockResolvedValue(null), verifiedHolderElsewhere: vi.fn().mockResolvedValue(null) } as never,
    );
    const moduleRef = await Test.createTestingModule({
      controllers: [OrganizationSsoController],
      providers: [{ provide: OrganizationSsoService, useValue: service }],
    })
      .overrideGuard(SsoDomainCheckThrottleGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(SsoVerifyDomainThrottleGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(SsoProviderWriteThrottleGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
    server = app.getHttpServer() as Server;
  });

  afterAll(async () => {
    await app.close();
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    upsert.mockReset();
    upsert.mockImplementation((_providerId: string, externalValue: string, internalRoleId: string) =>
      Promise.resolve({
        id: 'mapping-1',
        externalValue,
        internalRoleId,
        internalRole: { name: internalRoleId },
        createdAt: new Date('2026-01-01'),
        updatedAt: new Date('2026-01-02'),
      }),
    );
  });

  it('answers 403 with the shared grant message for a role above the caller', async () => {
    const response = await request(server)
      .put(`${PATH}/role-mappings`)
      .send({ externalValue: 'Finance', internalRoleId: 'role-billing' });

    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ message: 'Cannot grant permissions you do not hold: billing:manage' });
    expect(upsert).not.toHaveBeenCalled();
  });

  it('answers 200 with the mapping for a role the caller covers', async () => {
    const response = await request(server)
      .put(`${PATH}/role-mappings`)
      .send({ externalValue: 'Readers', internalRoleId: 'role-reader' });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ externalValue: 'Readers', internalRoleId: 'role-reader' });
    expect(upsert).toHaveBeenCalledTimes(1);
  });
});

describe('OrganizationSsoController PUT provider as an Admin (HTTP)', () => {
  let app: INestApplication;
  let server: Server;
  let store: RequestContext;
  const stored = {
    id: 'row-1',
    providerId: 'org-org-1',
    organizationId: 'org-1',
    issuer: 'https://idp.example.com',
    domain: 'example.com',
    oidcConfig: JSON.stringify({ issuer: 'https://idp.example.com', clientId: 'client-1', clientSecret: 'secret-1' }),
    enabled: true,
    required: false,
    exactDomain: false,
    defaultRoleId: null,
    strict: false,
    breakGlassUserId: null,
    demoteOnMissingClaim: false,
    rolesClaimName: null,
    domainVerificationToken: 'tok-1',
    domainVerifiedAt: new Date('2026-01-01'),
    domainSupersededAt: null,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-02'),
  };
  const body = { issuer: stored.issuer, domain: stored.domain, clientId: 'client-1' };
  const update = vi.fn();
  const updateIfUnchanged = vi.fn();
  const updateAndUnlinkAccountsIfUnchanged = vi.fn();
  const discover = vi.fn();
  const resolveTxt = vi.fn();

  beforeAll(async () => {
    vi.stubEnv('BETTER_AUTH_SECRET', 'test-better-auth-secret-at-least-32-chars-long');
    const adminPermissions = new Set(MAIN_APP_SYSTEM_ROLES.find((role) => role.slug === 'admin')?.permissions);
    const contextService = new ContextService(new DesignationOperatorPolicy());
    const service = new OrganizationSsoService(
      {
        findByProviderId: () => Promise.resolve(stored),
        update,
        updateIfUnchanged,
        updateAndUnlinkAccountsIfUnchanged,
      } as never,
      contextService,
      {} as never,
      discover,
      { resolveTxt },
      { log: vi.fn(), error: vi.fn(), warn: vi.fn() } as never,
      { findAllForProvider: () => Promise.resolve([]) } as never,
      new RbacService({} as never, { permissions: MAIN_APP_PERMISSIONS, systemRoles: MAIN_APP_SYSTEM_ROLES }),
      null,
      { resolveEffectivePermissions: vi.fn() },
      { consume: vi.fn(), recordFailure: vi.fn() } as never,
      { recordBestEffort: vi.fn() } as never,
      { refusalFor: vi.fn().mockResolvedValue(null), verifiedHolderElsewhere: vi.fn().mockResolvedValue(null) } as never,
    );
    const moduleRef = await Test.createTestingModule({
      controllers: [OrganizationSsoController],
      providers: [{ provide: OrganizationSsoService, useValue: service }],
    })
      .overrideGuard(SsoDomainCheckThrottleGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(SsoVerifyDomainThrottleGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(SsoProviderWriteThrottleGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = moduleRef.createNestApplication();
    app.use((_req: unknown, _res: unknown, next: () => void) => {
      store = {
        requestId: 'request-1',
        identity: {
          authType: AuthType.Session,
          organizationId: 'org-1',
          permissions: adminPermissions,
          session: { user: { id: 'u1', email: 'admin@example.com' } },
        } as never,
      };
      contextService.run(store, next);
    });
    await app.init();
    server = app.getHttpServer() as Server;
  });

  afterAll(async () => {
    await app.close();
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    update.mockReset();
    updateIfUnchanged.mockReset();
    updateIfUnchanged.mockImplementation((read: typeof stored, data: Record<string, unknown>) =>
      Promise.resolve({ ...read, ...data }),
    );
    updateAndUnlinkAccountsIfUnchanged.mockReset();
    discover.mockReset();
    resolveTxt.mockReset();
  });

  it('answers 403 with the permission message for a new issuer and records the denied permission', async () => {
    const response = await request(server)
      .put(PATH)
      .send({ ...body, issuer: 'https://other-idp.example.com' });

    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({
      statusCode: 403,
      message: 'You do not have permission to perform this action',
    });
    expect(store.intents).toEqual([
      expect.objectContaining({ resource: 'organization', action: 'configure-sso', denied: false }),
      expect.objectContaining({ resource: 'organization', action: 'manage-identity-provider', denied: true }),
    ]);
    expect(discover).not.toHaveBeenCalled();
    expect(updateIfUnchanged).not.toHaveBeenCalled();
    expect(updateAndUnlinkAccountsIfUnchanged).not.toHaveBeenCalled();
  });

  it('answers 403 for a domain verification, makes no DNS lookup and records the denied permission', async () => {
    const response = await request(server).post(`${PATH}/verify-domain`).send({});

    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({
      statusCode: 403,
      message: 'You do not have permission to perform this action',
    });
    expect(store.intents).toEqual([
      expect.objectContaining({ resource: 'organization', action: 'configure-sso', denied: false }),
      expect.objectContaining({ resource: 'organization', action: 'manage-identity-provider', denied: true }),
    ]);
    expect(resolveTxt).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('answers 403 for the stored client secret with no other change', async () => {
    const response = await request(server)
      .put(PATH)
      .send({ ...body, clientSecret: 'secret-1' });

    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ message: 'You do not have permission to perform this action' });
    expect(updateIfUnchanged).not.toHaveBeenCalled();
  });

  it('answers 400 for an empty client secret before the permission is asked', async () => {
    const response = await request(server)
      .put(PATH)
      .send({ ...body, clientSecret: '' });

    expect(response.status).toBe(400);
    expect(updateIfUnchanged).not.toHaveBeenCalled();
  });

  it('answers 403 for a change of the domain match mode and writes nothing', async () => {
    const response = await request(server)
      .put(PATH)
      .send({ ...body, exactDomain: true });

    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ message: 'You do not have permission to perform this action' });
    expect(updateIfUnchanged).not.toHaveBeenCalled();
  });

  it('answers 400 for an empty default role id before the permission is asked', async () => {
    const response = await request(server)
      .put(PATH)
      .send({ ...body, defaultRoleId: '' });

    expect(response.status).toBe(400);
    expect(updateIfUnchanged).not.toHaveBeenCalled();
  });

  it('answers 409 when the provider changed while the save was in progress', async () => {
    updateIfUnchanged.mockResolvedValueOnce(null);

    const response = await request(server)
      .put(PATH)
      .send({ ...body, enabled: false });

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({
      message: 'The SSO provider changed while this save was in progress; reload it and try again',
    });
  });

  it('answers 200 for a toggle of enabled and records no identity provider permission', async () => {
    const response = await request(server)
      .put(PATH)
      .send({ ...body, enabled: false });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      issuer: stored.issuer,
      enabled: false,
      exactDomain: false,
      defaultRoleId: null,
    });
    expect(store.intents).toEqual([
      expect.objectContaining({ resource: 'organization', action: 'configure-sso', denied: false }),
    ]);
    expect(updateIfUnchanged).toHaveBeenCalledTimes(1);
  });
});

describe('OrganizationSsoController PUT provider (HTTP)', () => {
  let app: INestApplication;
  let server: Server;
  const upsertProvider = vi.fn();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [OrganizationSsoController],
      providers: [{ provide: OrganizationSsoService, useValue: { upsertProvider } }],
    })
      .overrideGuard(SsoDomainCheckThrottleGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(SsoVerifyDomainThrottleGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(SsoProviderWriteThrottleGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
    server = app.getHttpServer() as Server;
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    upsertProvider.mockReset();
  });

  it('answers 400 for a strict request with no break-glass account', async () => {
    upsertProvider.mockRejectedValue(new BadRequestException('Strict mode needs a break-glass account'));

    const response = await request(server)
      .put(PATH)
      .send({ issuer: 'https://idp.example.com', domain: 'example.com', clientId: 'client-1', strict: true });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ message: 'Strict mode needs a break-glass account' });
    expect(upsertProvider).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({ strict: true }),
    );
  });

  it('answers 400 for an empty break-glass id before the service runs', async () => {
    const response = await request(server)
      .put(PATH)
      .send({ issuer: 'https://idp.example.com', domain: 'example.com', clientId: 'client-1', breakGlassUserId: '' });

    expect(response.status).toBe(400);
    expect(upsertProvider).not.toHaveBeenCalled();
  });
});

describe('OrganizationSsoController PUT provider with a failed discovery (HTTP)', () => {
  let app: INestApplication;
  let server: Server;
  const stored = {
    id: 'row-1',
    providerId: 'org-org-1',
    organizationId: 'org-1',
    issuer: 'https://idp.example.com',
    domain: 'example.com',
    oidcConfig: JSON.stringify({ issuer: 'https://idp.example.com', clientId: 'client-1', clientSecret: 'secret-1' }),
    enabled: false,
    required: false,
    exactDomain: false,
    defaultRoleId: null,
    strict: false,
    breakGlassUserId: null,
    demoteOnMissingClaim: false,
    rolesClaimName: null,
    domainVerificationToken: 'tok-1',
    domainVerifiedAt: null,
    domainSupersededAt: null,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
  };
  const discover = vi.fn();
  const updateAndUnlinkAccountsIfUnchanged = vi.fn();
  const recordFailure = vi.fn();
  const recordBestEffort = vi.fn();
  const warn = vi.fn();

  beforeAll(async () => {
    vi.stubEnv('BETTER_AUTH_SECRET', 'test-better-auth-secret-at-least-32-chars-long');
    const ownerPermissions = new Set(MAIN_APP_SYSTEM_ROLES.find((role) => role.slug === 'owner')?.permissions);
    const contextService = new ContextService(new DesignationOperatorPolicy());
    const service = new OrganizationSsoService(
      { findByProviderId: () => Promise.resolve(stored), updateAndUnlinkAccountsIfUnchanged } as never,
      contextService,
      {} as never,
      discover,
      { resolveTxt: vi.fn() },
      { log: vi.fn(), error: vi.fn(), warn } as never,
      { findAllForProvider: () => Promise.resolve([]) } as never,
      new RbacService({} as never, { permissions: MAIN_APP_PERMISSIONS, systemRoles: MAIN_APP_SYSTEM_ROLES }),
      null,
      { resolveEffectivePermissions: vi.fn() },
      { consume: vi.fn(), recordFailure } as never,
      { recordBestEffort } as never,
      { refusalFor: vi.fn().mockResolvedValue(null), verifiedHolderElsewhere: vi.fn().mockResolvedValue(null) } as never,
    );
    const moduleRef = await Test.createTestingModule({
      controllers: [OrganizationSsoController],
      providers: [{ provide: OrganizationSsoService, useValue: service }],
    })
      .overrideGuard(SsoDomainCheckThrottleGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(SsoVerifyDomainThrottleGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(SsoProviderWriteThrottleGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = moduleRef.createNestApplication();
    app.use((_req: unknown, _res: unknown, next: () => void) => {
      contextService.run(
        {
          requestId: 'request-1',
          identity: {
            authType: AuthType.Session,
            organizationId: 'org-1',
            permissions: ownerPermissions,
            session: { user: { id: 'u1', email: 'owner@example.com' } },
          } as never,
        },
        next,
      );
    });
    await app.init();
    server = app.getHttpServer() as Server;
  });

  afterAll(async () => {
    await app.close();
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    discover.mockReset();
    updateAndUnlinkAccountsIfUnchanged.mockReset();
    recordFailure.mockReset();
    recordBestEffort.mockReset();
    warn.mockReset();
  });

  const failures: [string, Error][] = [
    ['a refused connection', new Error('connect ECONNREFUSED 203.0.113.5:443')],
    ['a timeout', new DiscoveryError('discovery_timeout', 'Discovery request timed out')],
    ['a DNS failure', new Error('getaddrinfo ENOTFOUND oob.example.net')],
    ['an untrusted address', new DiscoveryError('discovery_untrusted_origin', 'not trusted by your trusted origins')],
    ['a document of another issuer', new DiscoveryError('issuer_mismatch', 'Discovered issuer does not match')],
    ['a document that is not JSON', new DiscoveryError('discovery_invalid_json', 'invalid JSON')],
  ];

  it('answers each failure with one 400 body that names no reason', async () => {
    const bodies: unknown[] = [];
    for (const [, failure] of failures) {
      discover.mockRejectedValueOnce(failure);
      const response = await request(server)
        .put(PATH)
        .send({ issuer: 'https://other-idp.example.com:443/realm', domain: 'example.com', clientId: 'client-1' });
      expect(response.status).toBe(400);
      bodies.push(response.body);
    }

    expect(new Set(bodies.map((body) => JSON.stringify(body))).size).toBe(1);
    expect(bodies[0]).toMatchObject({ statusCode: 400, message: 'The issuer could not be verified.' });
    expect(updateAndUnlinkAccountsIfUnchanged).not.toHaveBeenCalled();
    expect(recordFailure).toHaveBeenCalledTimes(failures.length);
    expect(recordFailure).toHaveBeenCalledWith('org-1', 'u1');
    expect(recordBestEffort).toHaveBeenCalledWith(
      expect.objectContaining({
        actionKey: 'sso-provider.discovery-failed',
        organizationId: 'org-1',
        actorId: 'u1',
        targetLabel: 'https://other-idp.example.com',
      }),
    );
    expect(warn.mock.calls.map(([line]) => String(line))).toContain(
      'OIDC discovery failed issuer="https://other-idp.example.com" code=discovery_timeout org=org-1 user=u1 requestId=request-1',
    );
  });

  it('answers a failed connection test with the same message for each failure', async () => {
    const errors: unknown[] = [];
    for (const [, failure] of failures) {
      discover.mockRejectedValueOnce(failure);
      const response = await request(server).post(`${PATH}/test-connection`).send({});
      expect(response.status).toBe(200);
      errors.push(response.body.discovery);
    }

    expect(new Set(errors.map((error) => JSON.stringify(error)))).toEqual(
      new Set([JSON.stringify({ ok: false, error: 'The issuer could not be verified.' })]),
    );
  });
});
