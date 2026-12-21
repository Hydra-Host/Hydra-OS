import { createPrismaClientOptions } from '@repo/database';
import { randomUUID } from 'crypto';
import { DesignationOperatorPolicy } from 'src/common/authz/operator-policy';
import { ContextService } from 'src/common/context/context.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrefixRepository } from '../prefix.repository';

const connectionString = process.env.DATABASE_URL;

describe.skipIf(!connectionString)('PrefixRepository.allocateNextPrefix (integration, live DB)', () => {
  let prisma: PrismaClient;
  let contextService: ContextService;
  let repository: PrefixRepository;
  let organizationId: string;

  beforeAll(async () => {
    prisma = new PrismaClient(createPrismaClientOptions({ connectionString: connectionString! }));
    contextService = new ContextService(new DesignationOperatorPolicy());
    repository = new PrefixRepository(prisma, contextService);
    const org = await prisma.organization.create({
      data: { name: `it-prefix-allocate-${randomUUID()}`, tenantType: 'SupplyCustomer' },
    });
    organizationId = org.id;
  }, 60_000);

  afterAll(async () => {
    await prisma.$executeRaw`
      DELETE FROM "Changelog" c
      USING "Prefix" p
      WHERE c."tableName" = 'Prefix' AND c.pk = p.id::uuid AND p."organizationId" = ${organizationId}
    `;
    await prisma.prefix.deleteMany({ where: { organizationId } });
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    await prisma.$disconnect();
  });

  it('allocates the first free child, then the next one, under a parent', async () => {
    const parent = await prisma.$queryRaw<Array<{ id: string }>>`
      INSERT INTO "Prefix" (id, prefix, "organizationId", "updatedAt")
      VALUES (gen_random_uuid(), '172.28.0.0/24'::cidr, ${organizationId}, now())
      RETURNING id
    `;
    const parentId = parent[0].id;

    const first = await contextService.runAsSystem(organizationId, () =>
      repository.allocateNextPrefix(parentId, { targetMask: 25 }),
    );
    const second = await contextService.runAsSystem(organizationId, () =>
      repository.allocateNextPrefix(parentId, { targetMask: 25 }),
    );

    expect(first).toMatchObject({ prefix: '172.28.0.0/25', parentId, organizationId, status: 'ACTIVE' });
    expect(second).toMatchObject({ prefix: '172.28.0.128/25', parentId, organizationId });
  });
});
