import type { PrismaClient } from 'src/prisma/prisma.client';
import { describe, expect, it, vi } from 'vitest';
import { AuthRepository } from '../auth.repo';

describe('AuthRepository.findOrganizationMember', () => {
  it('excludes soft-deleted members and soft-deleted nested members', async () => {
    const findFirst = vi.fn().mockResolvedValue(null);
    const prisma = { member: { findFirst } } as unknown as PrismaClient;
    const repo = new AuthRepository(prisma);

    await repo.findOrganizationMember('user-1', 'org-1');

    expect(findFirst).toHaveBeenCalledWith({
      where: { organizationId: 'org-1', userId: 'user-1', deletedAt: null },
      include: {
        user: true,
        organization: { include: { members: { where: { deletedAt: null } } } },
      },
    });
  });
});

describe('AuthRepository.findStrictSsoGate', () => {
  it('reads the strict, enabled and verified provider of the organization with three columns', async () => {
    const sessionsValidFrom = new Date('2026-03-01');
    const findFirst = vi
      .fn()
      .mockResolvedValue({ providerId: 'org-acme', breakGlassUserId: 'user-9', sessionsValidFrom });
    const prisma = { ssoProvider: { findFirst } } as unknown as PrismaClient;
    const repo = new AuthRepository(prisma);

    await expect(repo.findStrictSsoGate('org-1')).resolves.toEqual({
      providerId: 'org-acme',
      breakGlassUserId: 'user-9',
      sessionsValidFrom,
    });

    expect(findFirst).toHaveBeenCalledExactlyOnceWith({
      where: { organizationId: 'org-1', strict: true, enabled: true, domainVerifiedAt: { not: null } },
      select: { providerId: true, breakGlassUserId: true, sessionsValidFrom: true },
    });
  });
});

describe('AuthRepository.findSessionWithUser', () => {
  it('reads the session by id with its user', async () => {
    const findUnique = vi.fn().mockResolvedValue(null);
    const prisma = { session: { findUnique } } as unknown as PrismaClient;
    const repo = new AuthRepository(prisma);

    await expect(repo.findSessionWithUser('session-1')).resolves.toBeNull();

    expect(findUnique).toHaveBeenCalledExactlyOnceWith({ where: { id: 'session-1' }, include: { user: true } });
  });
});
