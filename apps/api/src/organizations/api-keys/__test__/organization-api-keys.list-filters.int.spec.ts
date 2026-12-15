import { createPrismaClientOptions } from '@repo/database';
import type { PaginationQuery } from '@repo/database/pagination';
import { randomUUID } from 'crypto';
import { AuthType, type IdentityContext } from 'src/auth/identity-context';
import { DesignationOperatorPolicy } from 'src/common/authz/operator-policy';
import { ContextService } from 'src/common/context/context.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { OrganizationApiKeysService } from '../organization-api-keys.service';

const connectionString = process.env.DATABASE_URL;

// The unit spec pins the `where` the config produces; this proves Prisma accepts it and that the
// row set and meta.totalItems both shrink — the symptom was a full list under a filtered-looking meta.
describe.skipIf(!connectionString)('api key list filters (integration, live DB)', () => {
  let prisma: PrismaClient;
  let contextService: ContextService;
  let service: OrganizationApiKeysService;
  let organizationId: string;
  let otherOrganizationId: string;
  let userId: string;
  let otherUserId: string;

  const logger = { log: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn(), verbose: vi.fn() };

  function identity(): IdentityContext {
    return {
      authType: AuthType.Session,
      role: 'Admin',
      organizationId,
      organization: { id: organizationId },
      permissions: new Set(['api-key:read']),
      session: { user: { id: userId, email: 'keys-filter@example.com', name: 'Keys Filter' } },
    } as unknown as IdentityContext;
  }

  const list = (query: PaginationQuery) =>
    new Promise<Awaited<ReturnType<OrganizationApiKeysService['listApiKeys']>>>((resolve, reject) => {
      contextService.run(
        {
          requestId: `req-${randomUUID()}`,
          identity: identity(),
          method: 'GET',
          path: '/api/v1/organizations/api-keys',
          ipAddress: '203.0.113.9',
          userAgent: 'vitest',
        },
        () => {
          service.listApiKeys(query).then(resolve, reject);
        },
      );
    });

  const makeKey = (name: string | null, ownerUserId: string, scopedTo: string) =>
    prisma.apiKey.create({
      data: { name, key: `brk_${randomUUID()}`, userId: ownerUserId, organizationId: scopedTo },
    });

  beforeAll(async () => {
    prisma = new PrismaClient(createPrismaClientOptions({ connectionString: connectionString! }));
    contextService = new ContextService(new DesignationOperatorPolicy());
    service = new OrganizationApiKeysService(
      contextService,
      prisma,
      { api: {} } as never,
      { resolveEffectivePermissions: vi.fn() } as never,
      { resolvesOperatorScope: () => false } as never,
      { record: vi.fn() } as never,
      logger as never,
    );

    const org = await prisma.organization.create({
      data: { name: `it-keyfilter-${randomUUID()}`, tenantType: 'SupplyCustomer' },
    });
    organizationId = org.id;

    const otherOrg = await prisma.organization.create({
      data: { name: `it-keyfilter-other-${randomUUID()}`, tenantType: 'SupplyCustomer' },
    });
    otherOrganizationId = otherOrg.id;

    const user = await prisma.user.create({
      data: { email: `keys-filter-${randomUUID()}@acme.example`, name: 'Keys Filter' },
    });
    userId = user.id;

    const other = await prisma.user.create({
      data: { email: `keys-filter-${randomUUID()}@other.example`, name: 'Other Owner' },
    });
    otherUserId = other.id;

    await makeKey('ci-runner', userId, organizationId);
    await makeKey('ci-deployer', userId, organizationId);
    await makeKey('release-bot', otherUserId, organizationId);
    // `name` is nullable, so an unnamed key is what a NOT ILIKE neq would wrongly hide.
    await makeKey(null, userId, organizationId);
    // Another org's key must stay invisible however the filter is written.
    await makeKey('ci-runner', userId, otherOrganizationId);
  }, 60_000);

  afterAll(async () => {
    await prisma.apiKey.deleteMany({ where: { userId: { in: [userId, otherUserId] } } });
    await prisma.organization.deleteMany({ where: { id: { in: [organizationId, otherOrganizationId] } } });
    await prisma.user.deleteMany({ where: { id: { in: [userId, otherUserId] } } });
    await prisma.$disconnect();
  });

  it('returns every key in the organization with no filter', async () => {
    const result = await list({});

    expect(result.meta.totalItems).toBe(4);
    expect(result.data.map((key) => key.name ?? '(unnamed)').sort()).toEqual([
      '(unnamed)',
      'ci-deployer',
      'ci-runner',
      'release-bot',
    ]);
  });

  it('narrows to the exactly-named key, within this organization only', async () => {
    const result = await list({ filters: 'name:eq:ci-runner' });

    expect(result.meta.totalItems).toBe(1);
    expect(result.data.map((key) => key.name)).toEqual(['ci-runner']);
  });

  it('narrows on a name substring', async () => {
    const result = await list({ filters: 'name:contains:ci-' });

    expect(result.meta.totalItems).toBe(2);
    expect(result.data.map((key) => key.name).sort()).toEqual(['ci-deployer', 'ci-runner']);
  });

  it('narrows on the creator email through the user relation', async () => {
    const result = await list({ filters: 'createdByEmail:contains:@other.example' });

    expect(result.meta.totalItems).toBe(1);
    expect(result.data.map((key) => key.name)).toEqual(['release-bot']);
  });

  it('keeps the unnamed key when excluding a name', async () => {
    const result = await list({ filters: 'name:neq:ci-runner' });

    expect(result.meta.totalItems).toBe(3);
    expect(result.data.map((key) => key.name ?? '(unnamed)').sort()).toEqual([
      '(unnamed)',
      'ci-deployer',
      'release-bot',
    ]);
  });

  it('returns nothing when the filter matches nothing, rather than the whole list', async () => {
    const result = await list({ filters: 'name:eq:no-such-key' });

    expect(result.meta.totalItems).toBe(0);
    expect(result.data).toEqual([]);
  });
});
