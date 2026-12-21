// Proves the boot wrapper of the operator SSO seed never rejects and stays quiet on a replica race.
// Setup: a mocked Nest container; the seed logic itself is covered in operator-sso-seed.spec.ts.
import { Logger } from '@nestjs/common';
import { RbacService } from '@repo/auth/rbac';
import { Prisma } from '@repo/database';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OrganizationSsoRepository } from '../../../organizations/sso/organization-sso.repository';
import { SsoRoleMappingsRepository } from '../../../organizations/sso/sso-role-mapping.repository';
import { PrismaClient } from '../../../prisma/prisma.client';
import { OPERATOR_SSO_SEED_LIMIT_MS, seedOperatorSsoProvider } from '../seed-operator-sso';

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const ISSUER = 'https://idp.example.com';
const LOCK_TX = { transaction: 'role-lock' };

const operatorSsoEnv = {
  BETTER_AUTH_SECRET: 'test-better-auth-secret-at-least-32-chars-long',
  HYDRAOS_OPERATOR_ORG_ID: ORG_ID,
  HYDRAOS_BOOTSTRAP_SSO_ISSUER: ISSUER,
  HYDRAOS_BOOTSTRAP_SSO_CLIENT_ID: 'client-1',
  HYDRAOS_BOOTSTRAP_SSO_CLIENT_SECRET: 'secret-1',
  HYDRAOS_BOOTSTRAP_SSO_DOMAIN: 'example.com',
};

const HTTP_ISSUER = 'http://127.0.0.1:5556/dex';
const httpIssuerEnv = { ...operatorSsoEnv, HYDRAOS_BOOTSTRAP_SSO_ISSUER: HTTP_ISSUER };
const simulationPosture = { NODE_ENV: 'development', HH_ENV: 'dev', LOCAL_SIMULATION_ENABLED: 'true' };

const mappingsOnlyEnv = {
  BETTER_AUTH_SECRET: operatorSsoEnv.BETTER_AUTH_SECRET,
  HYDRAOS_OPERATOR_ORG_ID: ORG_ID,
  HYDRAOS_BOOTSTRAP_SSO_ROLE_MAPPINGS: '{"hydraos.admin":"admin"}',
};

function makeApp(
  options: {
    createError?: Error;
    findError?: Error;
    discovery?: () => Promise<never>;
    existing?: Record<string, unknown>;
    roles?: { id: string; slug: string; organizationId: null; isOwnerCapable: boolean }[];
  } = {},
) {
  const repository = {
    findByProviderId: options.findError
      ? vi.fn().mockRejectedValue(options.findError)
      : vi.fn().mockResolvedValue(options.existing ?? null),
    create: options.createError
      ? vi.fn().mockRejectedValue(options.createError)
      : vi.fn((data: Record<string, unknown>) => Promise.resolve({ domainVerifiedAt: null, ...data })),
    update: vi.fn(),
    updateIfUnchanged: vi.fn(),
    updateAndUnlinkAccountsIfUnchanged: vi.fn(),
    markDomainVerified: vi.fn().mockResolvedValue(1),
  };
  const roleMappings = { findAllForProvider: vi.fn().mockResolvedValue([]), upsert: vi.fn() };
  const rbac = {
    listOrganizationRoles: vi.fn().mockResolvedValue(options.roles ?? []),
    getRoleById: vi.fn((roleId: string) => Promise.resolve((options.roles ?? []).find((role) => role.id === roleId))),
    withOwnerLock: vi.fn((_organizationId: string, action: (tx: unknown) => unknown) => action(LOCK_TX)),
  };
  const prisma = { organization: { findUnique: vi.fn().mockResolvedValue({ id: ORG_ID }) } };
  const discover = vi.fn((issuer: string) =>
    (options.discovery ?? Promise.resolve.bind(Promise))({
      issuer,
      discoveryEndpoint: `${issuer}/.well-known/openid-configuration`,
      authorizationEndpoint: `${issuer}/authorize`,
      tokenEndpoint: `${issuer}/token`,
      jwksEndpoint: `${issuer}/jwks`,
      userInfoEndpoint: `${issuer}/userinfo`,
      tokenEndpointAuthentication: 'client_secret_basic',
    }),
  );
  const get = vi.fn((token) => {
    if (token === PrismaClient) return prisma;
    if (token === OrganizationSsoRepository) return repository;
    if (token === SsoRoleMappingsRepository) return roleMappings;
    if (token === RbacService) return rbac;
    if (token === 'SSO_OIDC_DISCOVERY') return discover;
    throw new Error(`Unexpected token ${String(token)}`);
  });
  return { app: { get } as never, get, repository, discover, roleMappings };
}

describe('seedOperatorSsoProvider', () => {
  let logError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    logError = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('does nothing when the issuer and the role mappings are unset', async () => {
    const { app, get } = makeApp();

    await seedOperatorSsoProvider(app, { ...operatorSsoEnv, HYDRAOS_BOOTSTRAP_SSO_ISSUER: '' });

    expect(get).not.toHaveBeenCalled();
    expect(logError).not.toHaveBeenCalled();
  });

  it('writes the role mappings alone when the issuer is unset and the provider exists', async () => {
    const { app, repository, discover, roleMappings } = makeApp({
      existing: { providerId: `org-${ORG_ID}`, organizationId: ORG_ID },
      roles: [{ id: 'role-admin', slug: 'admin', organizationId: null, isOwnerCapable: false }],
    });

    await seedOperatorSsoProvider(app, mappingsOnlyEnv);

    expect(roleMappings.upsert).toHaveBeenCalledWith(`org-${ORG_ID}`, 'hydraos.admin', 'role-admin', LOCK_TX);
    expect(discover).not.toHaveBeenCalled();
    expect(repository.create).not.toHaveBeenCalled();
    expect(repository.update).not.toHaveBeenCalled();
    expect(repository.markDomainVerified).not.toHaveBeenCalled();
    expect(logError).not.toHaveBeenCalled();
  });

  it('writes nothing and logs no error when the issuer is unset and the provider does not exist', async () => {
    const { app, repository, roleMappings } = makeApp();

    await seedOperatorSsoProvider(app, mappingsOnlyEnv);

    expect(roleMappings.upsert).not.toHaveBeenCalled();
    expect(repository.create).not.toHaveBeenCalled();
    expect(Logger.prototype.warn).toHaveBeenCalledWith(expect.stringContaining('does not exist'));
    expect(logError).not.toHaveBeenCalled();
  });

  it('creates the provider with the discovery of the container', async () => {
    const { app, repository, discover } = makeApp();

    await seedOperatorSsoProvider(app, operatorSsoEnv);

    expect(discover).toHaveBeenCalledWith(ISSUER);
    expect(repository.create).toHaveBeenCalledTimes(1);
    expect(repository.markDomainVerified).toHaveBeenCalledTimes(1);
    expect(logError).not.toHaveBeenCalled();
  });

  it('accepts an http issuer in the simulation posture', async () => {
    const { app, repository } = makeApp();

    await seedOperatorSsoProvider(app, { ...httpIssuerEnv, ...simulationPosture });

    expect(repository.create).toHaveBeenCalledTimes(1);
    expect(logError).not.toHaveBeenCalled();
  });

  it.each([
    ['no simulation flag', { NODE_ENV: 'development', HH_ENV: 'dev' }],
    ['the flag outside an allowed environment', { ...simulationPosture, HH_ENV: 'prod' }],
    ['the flag under NODE_ENV production', { ...simulationPosture, NODE_ENV: 'production' }],
  ])('rejects an http issuer with %s', async (_label, posture) => {
    const { app, repository } = makeApp();

    await seedOperatorSsoProvider(app, { ...httpIssuerEnv, ...posture });

    expect(repository.create).not.toHaveBeenCalled();
    expect(logError).toHaveBeenCalledWith(expect.stringContaining('OIDC issuer must use HTTPS'));
  });

  it('logs one line and resolves when the seed fails', async () => {
    const { app } = makeApp({ findError: new Error('database is down') });

    await expect(seedOperatorSsoProvider(app, operatorSsoEnv)).resolves.toBeUndefined();

    expect(logError).toHaveBeenCalledTimes(1);
    expect(logError).toHaveBeenCalledWith(expect.stringContaining('database is down'));
  });

  it('logs one line and resolves on an invalid environment', async () => {
    const { app, get } = makeApp();

    await expect(seedOperatorSsoProvider(app, { ...operatorSsoEnv, HYDRAOS_BOOTSTRAP_SSO_DOMAIN: '' })).resolves.toBeUndefined();

    expect(get).not.toHaveBeenCalled();
    expect(logError).toHaveBeenCalledWith(expect.stringContaining('HYDRAOS_BOOTSTRAP_SSO_DOMAIN'));
  });

  it('returns at the time limit with one error line when discovery never answers', async () => {
    vi.useFakeTimers();
    const { app, repository } = makeApp({ discovery: () => new Promise<never>(() => {}) });
    const settled = vi.fn();

    const seeded = seedOperatorSsoProvider(app, operatorSsoEnv).then(settled);
    await vi.advanceTimersByTimeAsync(OPERATOR_SSO_SEED_LIMIT_MS - 1);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(seeded).resolves.toBeUndefined();

    expect(logError).toHaveBeenCalledTimes(1);
    expect(logError).toHaveBeenCalledWith(expect.stringContaining('15 s'));
    expect(logError).toHaveBeenCalledWith(expect.stringContaining('idp.example.com'));
    expect(logError.mock.calls[0][0]).not.toContain('secret-1');
    expect(repository.create).not.toHaveBeenCalled();
  });

  it('names the role mappings in the time limit line when the issuer is unset', async () => {
    vi.useFakeTimers();
    const { app, repository } = makeApp();
    repository.findByProviderId.mockReturnValue(new Promise<never>(() => {}));

    const seeded = seedOperatorSsoProvider(app, mappingsOnlyEnv);
    await vi.advanceTimersByTimeAsync(OPERATOR_SSO_SEED_LIMIT_MS);
    await expect(seeded).resolves.toBeUndefined();

    expect(logError).toHaveBeenCalledTimes(1);
    expect(logError).toHaveBeenCalledWith(expect.stringContaining('role mappings only'));
  });

  it('keeps a failure after the time limit out of the unhandled rejections', async () => {
    vi.useFakeTimers();
    let fail: (error: Error) => void = () => {};
    const late = new Promise<never>((_resolve, reject) => {
      fail = reject;
    });
    const { app } = makeApp({ discovery: () => late });
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);

    const seeded = seedOperatorSsoProvider(app, operatorSsoEnv);
    await vi.advanceTimersByTimeAsync(OPERATOR_SSO_SEED_LIMIT_MS);
    await seeded;
    fail(new Error('too late'));
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
    await new Promise((resolve) => setImmediate(resolve));
    process.off('unhandledRejection', unhandled);

    expect(unhandled).not.toHaveBeenCalled();
    expect(logError).toHaveBeenCalledTimes(1);
    expect(Logger.prototype.warn).toHaveBeenCalledWith(expect.stringContaining('after its time limit'));
  });

  it('stays quiet when another replica created the provider first', async () => {
    const raced = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
      code: 'P2002',
      clientVersion: 'test',
    });
    const { app, repository } = makeApp({ createError: raced });

    await expect(seedOperatorSsoProvider(app, operatorSsoEnv)).resolves.toBeUndefined();

    expect(repository.markDomainVerified).not.toHaveBeenCalled();
    expect(logError).not.toHaveBeenCalled();
  });
});
