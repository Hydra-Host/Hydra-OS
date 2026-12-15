// Proves against a live DB that a default change and a delete of the same project cannot leave an organization without a default project.
// Real service, records and Prisma; context and logger are stubs.
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import { createPrismaClientOptions, TenantType } from '@repo/database';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from 'src/prisma/prisma.client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DeploymentsProjectsService } from '../services/deployments.projects.service';

const connectionString = process.env.DATABASE_URL;
const PREFIX = `project-race-${randomUUID().slice(0, 8)}`;
const ROUNDS = 15;

describe.skipIf(!connectionString)('deployment project concurrent writes (integration, live DB)', () => {
  let prisma: PrismaClient;
  let organizationId: string;
  let service: DeploymentsProjectsService;

  beforeAll(async () => {
    prisma = new PrismaClient(createPrismaClientOptions({ connectionString: connectionString! }));
    const organization = await prisma.organization.create({
      data: { name: PREFIX, tenantType: TenantType.DemandCustomer },
    });
    organizationId = organization.id;
    ActiveRecordRegistry.configureForTest(prisma, () => ({
      organizationId,
      permissions: new Set(['deployment-project:read']),
    }));
    service = new DeploymentsProjectsService({ log: vi.fn(), warn: vi.fn(), error: vi.fn() } as never, {
      organizationId,
      requirePermission: vi.fn(),
    } as never);
    await prisma.deploymentProject.create({ data: { name: 'Default Project', isDefault: true, organizationId } });
  }, 60_000);

  afterAll(async () => {
    await prisma.deploymentProject.deleteMany({ where: { organizationId } });
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    ActiveRecordRegistry.configureForTest(null, null);
    await prisma.$disconnect();
  }, 60_000);

  it('keeps one active default project when a project is made default and deleted at once', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const project = await prisma.deploymentProject.create({ data: { name: `P${round}`, organizationId } });

      const [update, remove] = await Promise.allSettled([
        service.updateProject({ projectId: project.id, data: { isDefault: true } }),
        service.deleteProject({ projectId: project.id }),
      ]);

      const loser = update.status === 'rejected' ? update : remove;
      expect([update.status, remove.status].sort()).toEqual(['fulfilled', 'rejected']);
      expect(loser).toMatchObject({
        reason:
          loser === remove
            ? new BadRequestException('Default project cannot be deleted. Set another project as default first.')
            : new NotFoundException(`Project ${project.id} not found`),
      });

      const defaults = await prisma.deploymentProject.count({
        where: { organizationId, isDefault: true, deletedAt: null },
      });
      expect(defaults).toBe(1);
    }
  });
});
