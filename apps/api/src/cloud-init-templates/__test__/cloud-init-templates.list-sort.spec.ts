// Proves the cloud-init templates list ignores sort keys that name Object.prototype members
// and keeps its default order, instead of throwing (a 500). Prisma and the request context are stubbed.
import { Test } from '@nestjs/testing';
import { ContextService } from 'src/common/context/context.service';
import { createLoggerProvidersForTest } from 'src/common/logger-test-utils';
import { PrismaClient } from 'src/prisma/prisma.client';
import { describe, expect, it, vi } from 'vitest';
import { CloudInitTemplatesService } from '../cloud-init-templates.service';

async function buildService() {
  const findMany = vi.fn().mockResolvedValue([]);
  const module = await Test.createTestingModule({
    providers: [
      CloudInitTemplatesService,
      { provide: PrismaClient, useValue: { cloudInitTemplate: { findMany, count: vi.fn().mockResolvedValue(0) } } },
      { provide: ContextService, useValue: { organizationId: 'org-123', requirePermission: vi.fn() } },
      ...createLoggerProvidersForTest(),
    ],
  }).compile();
  return { service: module.get(CloudInitTemplatesService), findMany };
}

describe('CloudInitTemplatesService.list sort keys', () => {
  it.each(['__proto__', 'constructor'])('ignores sort=%s and orders by the default sort', async (sort) => {
    const { service, findMany } = await buildService();

    await expect(service.list({ sort })).resolves.toMatchObject({ data: [] });
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ orderBy: [{ createdAt: 'desc' }, { id: 'asc' }] }));
  });
});
