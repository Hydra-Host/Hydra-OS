// Proves the shared seed function creates, updates or keeps one provider row, verifies its domain, and encrypts a plain stored secret.
// Setup: a real writer over the real repository of a testing module with a Prisma double; discovery makes no network call.
import { ConflictException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Prisma, type SsoProvider } from '@repo/database';
import { decryptSsoClientSecret, encryptSsoClientSecret, type SsoOidcDiscovery } from '@repo/sso';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { z } from 'zod';

import { PrismaClient } from '../../../prisma/prisma.client';
import { OrganizationSsoProviderWriter, ssoProviderIdForOrganization } from '../organization-sso-provider.writer';
import { OrganizationSsoRepository } from '../organization-sso.repository';
import {
  reconcileSeededSsoProvider,
  type SsoProviderSeedOptionKey,
  type SsoProviderSeedOptions,
  type SsoProviderSeedSpec,
} from '../sso-provider-seed';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const PROVIDER_ID = ssoProviderIdForOrganization(ORG_ID);
const PEPPER = 'test-better-auth-secret-at-least-32-chars-long';
const OTHER_PEPPER = 'secret-of-an-earlier-allocation-at-least-32-chars';
const ISSUER = 'https://idp.example.com';

const StoredConfigSchema = z.object({
  issuer: z.string(),
  clientId: z.string(),
  clientSecret: z.string(),
  tokenEndpoint: z.string(),
  jwksEndpoint: z.string(),
});

const storedConfig = (clientSecret: string) => ({
  issuer: ISSUER,
  clientId: 'client-1',
  clientSecret,
  authorizationEndpoint: `${ISSUER}/authorize`,
  tokenEndpoint: `${ISSUER}/token`,
  jwksEndpoint: `${ISSUER}/jwks`,
  discoveryEndpoint: `${ISSUER}/.well-known/openid-configuration`,
});

const row = (overrides: Partial<SsoProvider> = {}): SsoProvider => ({
  id: 'row-1',
  issuer: ISSUER,
  domain: 'example.com',
  oidcConfig: JSON.stringify(storedConfig(encryptSsoClientSecret(PEPPER, 'secret-1'))),
  samlConfig: null,
  providerId: PROVIDER_ID,
  userId: null,
  organizationId: ORG_ID,
  enabled: true,
  required: false,
  exactDomain: false,
  defaultRoleId: null,
  strict: false,
  breakGlassUserId: null,
  demoteOnMissingClaim: false,
  sessionsValidFrom: new Date('2026-01-01'),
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

const seedSpec = (overrides: Partial<SsoProviderSeedSpec> = {}): SsoProviderSeedSpec => ({
  organizationId: ORG_ID,
  issuer: ISSUER,
  clientId: 'client-1',
  clientSecret: 'secret-1',
  domain: 'example.com',
  ...overrides,
});

const uniqueViolation = () =>
  new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' });

async function build(options: { existing?: SsoProvider; createError?: Error; verifiedCount?: number } = {}) {
  const base = options.existing ?? row({ enabled: false, domainVerifiedAt: null });
  const prisma = {
    ssoProvider: {
      findUnique: vi.fn().mockResolvedValue(options.existing ?? null),
      create: options.createError
        ? vi.fn().mockRejectedValue(options.createError)
        : vi.fn(({ data }: { data: Partial<SsoProvider> }) => Promise.resolve({ ...base, ...data })),
      update: vi.fn(({ data }: { data: Partial<SsoProvider> }) => Promise.resolve({ ...base, ...data })),
      updateManyAndReturn: vi.fn(({ data }: { where: Partial<SsoProvider>; data: Partial<SsoProvider> }) =>
        Promise.resolve([{ ...base, ...data }]),
      ),
      updateMany: vi.fn().mockResolvedValue({ count: options.verifiedCount ?? 1 }),
    },
    account: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
    $transaction: vi.fn((work: Promise<unknown>[] | ((tx: unknown) => Promise<unknown>)) =>
      Array.isArray(work) ? Promise.all(work) : work(prisma),
    ),
  };
  return { ...(await seedDepsOver(prisma)), prisma };
}

async function seedDepsOver(prisma: object) {
  const moduleRef = await Test.createTestingModule({
    providers: [OrganizationSsoRepository, { provide: PrismaClient, useValue: prisma }],
  }).compile();
  const repository = moduleRef.get(OrganizationSsoRepository);
  const discover = vi.fn<SsoOidcDiscovery>((issuer) =>
    Promise.resolve({
      issuer,
      discoveryEndpoint: `${issuer}/.well-known/openid-configuration`,
      authorizationEndpoint: `${issuer}/authorize`,
      tokenEndpoint: `${issuer}/token`,
      jwksEndpoint: `${issuer}/jwks`,
      userInfoEndpoint: `${issuer}/userinfo`,
      tokenEndpointAuthentication: 'client_secret_basic',
    }),
  );
  const writer = new OrganizationSsoProviderWriter(repository, discover, { warn: vi.fn() }, PEPPER);
  return { deps: { writer, repository }, discover };
}

async function buildOnTable(initial: SsoProvider) {
  const stored: Record<string, unknown> = { ...initial };
  const writes: Record<string, unknown>[] = [];
  const conditions: Record<string, unknown>[] = [];
  const NotSchema = z.object({ not: z.unknown() });
  const holds = (key: string, expected: unknown) => {
    const negated = NotSchema.safeParse(expected);
    return negated.success ? stored[key] !== negated.data.not : stored[key] === expected;
  };
  let gate: Promise<void> | null = null;
  let reachGate = () => {};
  const passGate = async () => {
    if (!gate) return;
    const held = gate;
    gate = null;
    reachGate();
    await held;
  };
  const prisma = {
    ssoProvider: {
      findUnique: () => Promise.resolve({ ...stored }),
      update: async ({ data }: { data: Record<string, unknown> }) => {
        await passGate();
        writes.push(data);
        return { ...Object.assign(stored, data) };
      },
      updateManyAndReturn: async ({ where, data }: Record<'where' | 'data', Record<string, unknown>>) => {
        await passGate();
        conditions.push(where);
        if (!Object.entries(where).every(([key, value]) => stored[key] === value)) return [];
        writes.push(data);
        return [{ ...Object.assign(stored, data) }];
      },
      updateMany: ({ where, data }: Record<'where' | 'data', Record<string, unknown>>) => {
        if (!Object.entries(where).every(([key, value]) => holds(key, value))) return Promise.resolve({ count: 0 });
        Object.assign(stored, data);
        return Promise.resolve({ count: 1 });
      },
    },
    account: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
    $transaction: (work: Promise<unknown>[] | ((tx: unknown) => Promise<unknown>)) =>
      Array.isArray(work) ? Promise.all(work) : work(prisma),
  };
  const holdNextWrite = () => {
    let release = () => {};
    gate = new Promise<void>((resolve) => (release = resolve));
    const reached = new Promise<void>((resolve) => (reachGate = resolve));
    return { release, reached };
  };
  return { ...(await seedDepsOver(prisma)), prisma, stored, writes, conditions, holdNextWrite };
}

describe('reconcileSeededSsoProvider', () => {
  it('creates the provider, verifies the domain and enables it', async () => {
    const { deps, prisma } = await build();

    const outcome = await reconcileSeededSsoProvider(deps, seedSpec());

    expect(prisma.ssoProvider.create).toHaveBeenCalledTimes(1);
    expect(prisma.ssoProvider.create.mock.calls[0][0].data).toMatchObject({
      providerId: PROVIDER_ID,
      organizationId: ORG_ID,
      issuer: ISSUER,
      domain: 'example.com',
      enabled: false,
      required: false,
      rolesClaimName: null,
    });
    expect(prisma.ssoProvider.updateMany).toHaveBeenCalledTimes(2);
    expect(prisma.ssoProvider.updateMany.mock.calls[1][0].data).toEqual({
      domainVerifiedAt: expect.any(Date),
      domainSupersededAt: null,
      enabled: true,
    });
    expect(outcome).toEqual({ status: 'created', providerId: PROVIDER_ID, domainVerified: true });
  });

  it('writes nothing and unlinks nothing when each value is the same and the secret is encrypted', async () => {
    const { deps, prisma, discover } = await build({ existing: row() });

    const outcome = await reconcileSeededSsoProvider(deps, seedSpec());

    expect(outcome).toEqual({ status: 'unchanged', providerId: PROVIDER_ID, domainVerified: false });
    expect(prisma.ssoProvider.create).not.toHaveBeenCalled();
    expect(prisma.ssoProvider.update).not.toHaveBeenCalled();
    expect(prisma.ssoProvider.updateManyAndReturn).not.toHaveBeenCalled();
    expect(prisma.ssoProvider.updateMany).not.toHaveBeenCalled();
    expect(prisma.account.deleteMany).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(discover).not.toHaveBeenCalled();
  });

  it('updates a changed client id and keeps enabled and required', async () => {
    const { deps, prisma } = await build({ existing: row({ enabled: true, required: true }) });

    const outcome = await reconcileSeededSsoProvider(deps, seedSpec({ clientId: 'client-2' }));

    expect(prisma.ssoProvider.updateManyAndReturn).toHaveBeenCalledTimes(1);
    expect(prisma.ssoProvider.updateManyAndReturn.mock.calls[0][0].data).toMatchObject({ enabled: true, required: true });
    expect(prisma.account.deleteMany).not.toHaveBeenCalled();
    expect(outcome).toEqual({ status: 'updated', providerId: PROVIDER_ID, domainVerified: false });
  });

  it('turns a provider off, unlinks its accounts and verifies again on a new domain', async () => {
    const { deps, prisma } = await build({ existing: row({ enabled: true, required: true }) });

    const outcome = await reconcileSeededSsoProvider(deps, seedSpec({ domain: 'other.example.com' }));

    expect(prisma.ssoProvider.updateManyAndReturn).toHaveBeenCalledTimes(1);
    expect(prisma.ssoProvider.updateManyAndReturn.mock.calls[0][0].data).toMatchObject({
      domain: 'other.example.com',
      enabled: false,
      required: false,
      domainVerifiedAt: null,
    });
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(prisma.account.deleteMany).toHaveBeenCalledWith({ where: { providerId: PROVIDER_ID } });
    expect(outcome).toEqual({ status: 'updated', providerId: PROVIDER_ID, domainVerified: true });
  });

  it('stores an encrypted secret for a row whose secret is not encrypted', async () => {
    const stored = storedConfig('brokkr-local-secret');
    const { deps, prisma } = await build({ existing: row({ oidcConfig: JSON.stringify(stored) }) });

    const outcome = await reconcileSeededSsoProvider(deps, seedSpec({ clientSecret: 'brokkr-local-secret' }));

    expect(prisma.ssoProvider.updateManyAndReturn).toHaveBeenCalledTimes(1);
    const written = StoredConfigSchema.parse(JSON.parse(prisma.ssoProvider.updateManyAndReturn.mock.calls[0][0].data.oidcConfig));
    expect(written.clientSecret).toMatch(/^enc:v1:/);
    expect(decryptSsoClientSecret(PEPPER, written.clientSecret)).toBe('brokkr-local-secret');
    expect(written).toMatchObject({
      issuer: stored.issuer,
      clientId: stored.clientId,
      tokenEndpoint: stored.tokenEndpoint,
      jwksEndpoint: stored.jwksEndpoint,
    });
    expect(prisma.account.deleteMany).not.toHaveBeenCalled();
    expect(outcome.status).toBe('updated');
  });

  it('encrypts the secret again and unlinks no account when another pepper encrypted the stored one', async () => {
    const stored = storedConfig(encryptSsoClientSecret(OTHER_PEPPER, 'secret-1'));
    const existing = row({ oidcConfig: JSON.stringify(stored), enabled: true, required: true });
    const { deps, prisma } = await build({ existing });

    const outcome = await reconcileSeededSsoProvider(deps, seedSpec());

    expect(prisma.ssoProvider.updateManyAndReturn).toHaveBeenCalledTimes(1);
    const { where, data } = prisma.ssoProvider.updateManyAndReturn.mock.calls[0][0];
    expect(where).toMatchObject({ id: existing.id, oidcConfig: existing.oidcConfig });
    const written = StoredConfigSchema.parse(JSON.parse(data.oidcConfig ?? ''));
    expect(decryptSsoClientSecret(PEPPER, written.clientSecret)).toBe('secret-1');
    expect(data).toMatchObject({ enabled: true, required: true });
    expect(data).not.toHaveProperty('domainVerifiedAt');
    expect(data).not.toHaveProperty('domainVerificationToken');
    expect(prisma.account.deleteMany).not.toHaveBeenCalled();
    expect(prisma.ssoProvider.updateMany).not.toHaveBeenCalled();
    expect(outcome).toEqual({ status: 'updated', providerId: PROVIDER_ID, domainVerified: false });
  });

  it('rethrows the parse error of a stored config that is not JSON', async () => {
    const { deps, prisma } = await build({ existing: row({ oidcConfig: '{' }) });

    await expect(reconcileSeededSsoProvider(deps, seedSpec())).rejects.toThrow(SyntaxError);
    expect(prisma.ssoProvider.updateManyAndReturn).not.toHaveBeenCalled();
  });

  it('reports created-elsewhere on a unique violation', async () => {
    const { deps, prisma } = await build({ createError: uniqueViolation() });

    const outcome = await reconcileSeededSsoProvider(deps, seedSpec());

    expect(outcome).toEqual({ status: 'created-elsewhere', providerId: PROVIDER_ID });
    expect(prisma.ssoProvider.updateMany).not.toHaveBeenCalled();
  });

  it('ends as unchanged when another replica lands the same issuer change first, and unlinks once', async () => {
    const { deps, prisma, writes, holdNextWrite } = await buildOnTable(row());
    const spec = seedSpec({ issuer: 'https://idp2.example.com' });
    const held = holdNextWrite();
    const first = reconcileSeededSsoProvider(deps, spec);
    await held.reached;

    const second = await reconcileSeededSsoProvider(deps, spec);
    held.release();

    expect(second).toEqual({ status: 'updated', providerId: PROVIDER_ID, domainVerified: false });
    await expect(first).resolves.toEqual({ status: 'unchanged', providerId: PROVIDER_ID, domainVerified: false });
    expect(writes).toHaveLength(1);
    expect(prisma.account.deleteMany).toHaveBeenCalledTimes(1);
  });

  it('writes one more time when the row still differs after a conflict', async () => {
    const { deps, prisma, stored, writes, holdNextWrite } = await buildOnTable(row());
    const held = holdNextWrite();
    const first = reconcileSeededSsoProvider(deps, seedSpec({ clientId: 'client-2' }));
    await held.reached;

    await reconcileSeededSsoProvider(deps, seedSpec({ clientId: 'client-3' }));
    held.release();

    await expect(first).resolves.toMatchObject({ status: 'updated' });
    expect(writes).toHaveLength(2);
    expect(StoredConfigSchema.parse(JSON.parse(z.string().parse(stored.oidcConfig))).clientId).toBe('client-2');
    expect(prisma.account.deleteMany).not.toHaveBeenCalled();
  });

  it('fails on a second conflict', async () => {
    const { deps, prisma } = await build({ existing: row() });
    prisma.ssoProvider.updateManyAndReturn.mockResolvedValue([]);

    await expect(reconcileSeededSsoProvider(deps, seedSpec({ clientId: 'client-2' }))).rejects.toThrow(
      ConflictException,
    );
    expect(prisma.ssoProvider.findUnique).toHaveBeenCalledTimes(2);
    expect(prisma.ssoProvider.updateManyAndReturn).toHaveBeenCalledTimes(2);
  });

  it('reads the row one time when the write fails with an error that is no conflict', async () => {
    const { deps, prisma, discover } = await build({ existing: row() });
    discover.mockRejectedValueOnce(new Error('idp down'));

    await expect(reconcileSeededSsoProvider(deps, seedSpec({ clientId: 'client-2' }))).rejects.toThrow(
      'The issuer could not be verified.',
    );
    expect(prisma.ssoProvider.findUnique).toHaveBeenCalledTimes(1);
    expect(prisma.ssoProvider.updateManyAndReturn).not.toHaveBeenCalled();
  });

  it('throws when the row changes during the verification', async () => {
    const { deps } = await build({ verifiedCount: 0 });

    await expect(reconcileSeededSsoProvider(deps, seedSpec())).rejects.toThrow(
      'changed while its domain was verified',
    );
  });

  it('takes a lost verification as done when another replica verified the same domain', async () => {
    const unverified = row({ enabled: false, domainVerifiedAt: null });
    const { deps, prisma } = await build({ existing: unverified, verifiedCount: 0 });
    prisma.ssoProvider.findUnique
      .mockResolvedValueOnce(unverified)
      .mockResolvedValueOnce(row({ enabled: true, domainVerifiedAt: new Date('2026-03-01') }));

    const outcome = await reconcileSeededSsoProvider(deps, seedSpec());

    expect(outcome).toEqual({ status: 'unchanged', providerId: PROVIDER_ID, domainVerified: false });
    expect(prisma.ssoProvider.updateMany).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['is still unverified', row({ enabled: false, domainVerifiedAt: null })],
    ['is verified for another domain', row({ domain: 'other.example.com' })],
  ])('throws when the verification is lost and the row %s', async (_case, current) => {
    const unverified = row({ enabled: false, domainVerifiedAt: null });
    const { deps, prisma } = await build({ existing: unverified, verifiedCount: 0 });
    prisma.ssoProvider.findUnique.mockResolvedValueOnce(unverified).mockResolvedValueOnce(current);

    await expect(reconcileSeededSsoProvider(deps, seedSpec())).rejects.toThrow(
      'changed while its domain was verified',
    );
  });

  it('rethrows a create error that is not a unique violation', async () => {
    const { deps, prisma } = await build({ createError: new Error('connection lost') });

    await expect(reconcileSeededSsoProvider(deps, seedSpec())).rejects.toThrow('connection lost');
    expect(prisma.ssoProvider.updateMany).not.toHaveBeenCalled();
  });
});

describe('reconcileSeededSsoProvider options', () => {
  const options: Required<SsoProviderSeedOptions> = { exactDomain: true, defaultRoleId: 'role-1' };

  it('passes the options to the create write', async () => {
    const { deps, prisma } = await build();

    await reconcileSeededSsoProvider(deps, seedSpec({ options }));

    expect(prisma.ssoProvider.create.mock.calls[0][0].data).toMatchObject(options);
  });

  it('writes no option at create when the spec has none', async () => {
    const { deps, prisma } = await build();

    await reconcileSeededSsoProvider(deps, seedSpec());

    const created = prisma.ssoProvider.create.mock.calls[0][0].data;
    expect(created).not.toHaveProperty('exactDomain');
    expect(created).not.toHaveProperty('defaultRoleId');
  });

  it('passes the options with a config change', async () => {
    const { deps, prisma } = await build({ existing: row() });

    const outcome = await reconcileSeededSsoProvider(deps, seedSpec({ clientId: 'client-2', options }));

    expect(prisma.ssoProvider.updateManyAndReturn).toHaveBeenCalledTimes(1);
    const data = prisma.ssoProvider.updateManyAndReturn.mock.calls[0][0].data;
    expect(data).toMatchObject(options);
    expect(StoredConfigSchema.parse(JSON.parse(data.oidcConfig ?? '')).clientId).toBe('client-2');
    expect(outcome.status).toBe('updated');
  });

  it('writes only the options, on the row that it read, when only an option differs', async () => {
    const existing = row();
    const { deps, prisma, discover } = await build({ existing });

    const outcome = await reconcileSeededSsoProvider(deps, seedSpec({ options }));

    expect(prisma.ssoProvider.updateManyAndReturn).toHaveBeenCalledTimes(1);
    const write = prisma.ssoProvider.updateManyAndReturn.mock.calls[0][0];
    expect(write.data).toEqual(options);
    expect(write.where).toMatchObject({ id: existing.id, oidcConfig: existing.oidcConfig, exactDomain: false });
    expect(prisma.ssoProvider.update).not.toHaveBeenCalled();
    expect(prisma.account.deleteMany).not.toHaveBeenCalled();
    expect(prisma.ssoProvider.updateMany).not.toHaveBeenCalled();
    expect(discover).not.toHaveBeenCalled();
    expect(outcome).toEqual({ status: 'updated', providerId: PROVIDER_ID, domainVerified: false });
  });

  it('writes nothing when the options equal the row', async () => {
    const { deps, prisma } = await build({ existing: row(options) });

    const outcome = await reconcileSeededSsoProvider(deps, seedSpec({ options }));

    expect(prisma.ssoProvider.updateManyAndReturn).not.toHaveBeenCalled();
    expect(outcome.status).toBe('unchanged');
  });

  it('applies its config again when another writer changed the row before the option write', async () => {
    const { deps, prisma, stored, holdNextWrite } = await buildOnTable(row());
    const held = holdNextWrite();
    const first = reconcileSeededSsoProvider(deps, seedSpec({ options }));
    await held.reached;

    await reconcileSeededSsoProvider(deps, seedSpec({ clientId: 'client-2' }));
    held.release();

    await expect(first).resolves.toMatchObject({ status: 'updated' });
    expect(stored).toMatchObject(options);
    expect(StoredConfigSchema.parse(JSON.parse(z.string().parse(stored.oidcConfig))).clientId).toBe('client-1');
    expect(prisma.account.deleteMany).not.toHaveBeenCalled();
  });

  it('writes a changed option before it verifies the domain, so the write does not conflict with its own verification', async () => {
    const { deps, stored, conditions } = await buildOnTable(row({ enabled: false, domainVerifiedAt: null }));

    const outcome = await reconcileSeededSsoProvider(deps, seedSpec({ options: { exactDomain: true } }));

    expect(outcome).toEqual({ status: 'updated', providerId: PROVIDER_ID, domainVerified: true });
    expect(conditions).toEqual([expect.objectContaining({ domainVerifiedAt: null })]);
    expect(stored).toMatchObject({ exactDomain: true, enabled: true, domainVerifiedAt: expect.any(Date) });
  });

  it('reads the row again on the next run, so an option write after a verification does not conflict', async () => {
    const { deps, stored, conditions } = await buildOnTable(row({ enabled: false, domainVerifiedAt: null }));
    await reconcileSeededSsoProvider(deps, seedSpec());
    const verifiedAt = stored.domainVerifiedAt;

    const outcome = await reconcileSeededSsoProvider(deps, seedSpec({ options: { exactDomain: true } }));

    expect(outcome).toEqual({ status: 'updated', providerId: PROVIDER_ID, domainVerified: false });
    expect(conditions).toEqual([expect.objectContaining({ domainVerifiedAt: verifiedAt })]);
    expect(stored).toMatchObject({ exactDomain: true, domainVerifiedAt: verifiedAt });
  });

  it('leaves the strict options of a provider as they are', async () => {
    const strictRow = row({ required: true, strict: true, breakGlassUserId: 'user-9', demoteOnMissingClaim: true });
    const { deps, stored } = await buildOnTable(strictRow);

    await reconcileSeededSsoProvider(deps, seedSpec({ clientId: 'client-2', options: { exactDomain: true } }));

    expect(stored).toMatchObject({ strict: true, breakGlassUserId: 'user-9', demoteOnMissingClaim: true });
  });

  it('turns strict mode off when the seed moves a strict provider to a new domain', async () => {
    const { deps, prisma } = await build({
      existing: row({ required: true, strict: true, breakGlassUserId: 'user-9' }),
    });

    await reconcileSeededSsoProvider(deps, seedSpec({ domain: 'other.example.com' }));

    expect(prisma.ssoProvider.updateManyAndReturn.mock.calls[0][0].data).toMatchObject({
      domain: 'other.example.com',
      enabled: false,
      required: false,
      strict: false,
    });
  });

  it('has one option key for each provider option of the row write type', () => {
    expectTypeOf<SsoProviderSeedOptionKey>().toEqualTypeOf<'exactDomain' | 'defaultRoleId'>();
  });
});
