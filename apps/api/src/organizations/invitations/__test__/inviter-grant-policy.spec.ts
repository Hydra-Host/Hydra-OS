import type { Prisma } from '@repo/database';
import { describe, expect, it, vi } from 'vitest';
import { InviterGrantPolicy } from '../inviter-grant-policy';

const tx = { transaction: true } as unknown as Prisma.TransactionClient;
const invitation = { inviterId: 'inviter-1', organizationId: 'org-1' };
const role = { id: 'role-invited', rolePermissions: [] } as never;
const live = { id: 'm-1', deletedAt: null, assignedRoleId: 'role-inviter', user: { banned: false, banExpires: null } };

function build(opts: { membership: unknown; permissions?: ReadonlySet<string>; canAssign?: boolean | Error }) {
  const repository = { findInviterMembership: vi.fn().mockResolvedValue(opts.membership) };
  const rbacService = {
    userIsBanned: vi.fn((user: { banned: boolean }) => user.banned),
    canAssignRoleBy: vi.fn(() => {
      if (opts.canAssign instanceof Error) throw opts.canAssign;
      return opts.canAssign ?? true;
    }),
  };
  const rbacResolver = {
    resolveEffectivePermissions: vi.fn().mockResolvedValue(opts.permissions ?? new Set(['invitation:create'])),
  };
  const policy = new InviterGrantPolicy(repository as never, rbacService as never, rbacResolver as never);
  return { policy, repository, rbacService, rbacResolver };
}

describe('InviterGrantPolicy', () => {
  it('allows an inviter with no membership row without resolving permissions', async () => {
    const { policy, repository, rbacResolver } = build({ membership: null });
    await expect(policy.canStillGrant(invitation, role, tx)).resolves.toBe(true);
    expect(repository.findInviterMembership).toHaveBeenCalledWith('inviter-1', 'org-1', tx);
    expect(rbacResolver.resolveEffectivePermissions).not.toHaveBeenCalled();
  });

  it('refuses a soft deleted membership before resolving permissions', async () => {
    const { policy, rbacResolver } = build({ membership: { ...live, deletedAt: new Date() } });
    await expect(policy.canStillGrant(invitation, role, tx)).resolves.toBe(false);
    expect(rbacResolver.resolveEffectivePermissions).not.toHaveBeenCalled();
  });

  it('refuses a banned inviter before resolving permissions', async () => {
    const { policy, rbacResolver } = build({ membership: { ...live, user: { banned: true, banExpires: null } } });
    await expect(policy.canStillGrant(invitation, role, tx)).resolves.toBe(false);
    expect(rbacResolver.resolveEffectivePermissions).not.toHaveBeenCalled();
  });

  it('refuses an inviter whose role no longer holds invitation:create', async () => {
    const { policy, rbacService } = build({ membership: live, permissions: new Set(['member:read']) });
    await expect(policy.canStillGrant(invitation, role, tx)).resolves.toBe(false);
    expect(rbacService.canAssignRoleBy).not.toHaveBeenCalled();
  });

  it('refuses when the inviter role cannot grant the invited role', async () => {
    const { policy } = build({ membership: live, canAssign: false });
    await expect(policy.canStillGrant(invitation, role, tx)).resolves.toBe(false);
  });

  it('allows a live inviter that can grant the invited role, resolving permissions under the transaction', async () => {
    const permissions = new Set(['invitation:create']);
    const { policy, rbacService, rbacResolver } = build({ membership: live, permissions });
    await expect(policy.canStillGrant(invitation, role, tx)).resolves.toBe(true);
    expect(rbacResolver.resolveEffectivePermissions).toHaveBeenCalledWith(
      'role-inviter',
      { operatorAudience: true },
      tx,
    );
    expect(rbacService.canAssignRoleBy).toHaveBeenCalledWith(role, permissions, true);
  });

  it('does not turn an unexpected assignability error into a refusal', async () => {
    const failure = new Error('database unavailable');
    const { policy } = build({ membership: live, canAssign: failure });
    await expect(policy.canStillGrant(invitation, role, tx)).rejects.toBe(failure);
  });
});
