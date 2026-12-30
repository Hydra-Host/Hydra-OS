// The members page shows pending invitations only; its results count comes from this list's count, so the status filter must reach the count query too.
import type { PrismaClient } from 'src/prisma/prisma.client';
import { describe, expect, it, vi } from 'vitest';
import { OrganizationInvitationsRepository } from '../organization-invitations.repository';

function repositoryWithSpies() {
  const invitation = { findMany: vi.fn().mockResolvedValue([]), count: vi.fn().mockResolvedValue(0) };
  const member = { findUnique: vi.fn().mockResolvedValue(null) };
  const repository = new OrganizationInvitationsRepository({ invitation, member } as unknown as PrismaClient);
  return { repository, invitation, member };
}

describe('OrganizationInvitationsRepository.findByOrganizationIdPaginated', () => {
  it('excludes non-pending invitations from both the rows and the total when filtered by status', async () => {
    const { repository, invitation } = repositoryWithSpies();

    await repository.findByOrganizationIdPaginated('org-1', { filters: 'status:eq:pending' });

    const pendingInOrg = { organizationId: 'org-1', AND: [{ status: 'pending' }] };
    expect(invitation.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: pendingInOrg }));
    expect(invitation.count).toHaveBeenCalledWith({ where: pendingInOrg });
  });
});

describe('OrganizationInvitationsRepository.findInviterMembership', () => {
  it('reads the member by its user and organization key without filtering out soft-deleted rows', async () => {
    const { repository, member } = repositoryWithSpies();

    await repository.findInviterMembership('user-1', 'org-1');

    expect(member.findUnique).toHaveBeenCalledWith({
      where: { userId_organizationId: { userId: 'user-1', organizationId: 'org-1' } },
      select: {
        id: true,
        deletedAt: true,
        assignedRoleId: true,
        user: { select: { banned: true, banExpires: true } },
      },
    });
  });

  it('reads through the given transaction client instead of the pool', async () => {
    const { repository, member } = repositoryWithSpies();
    const txMember = { findUnique: vi.fn().mockResolvedValue({ id: 'm-1' }) };

    const result = await repository.findInviterMembership('user-1', 'org-1', { member: txMember } as never);

    expect(result).toEqual({ id: 'm-1' });
    expect(txMember.findUnique).toHaveBeenCalledTimes(1);
    expect(member.findUnique).not.toHaveBeenCalled();
  });
});
